import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callerRpc: vi.fn(),
  getRequest: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  storageFrom: vi.fn(),
  serviceStorage: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mocks.getRequest }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc, storage: { from: mocks.storageFrom } },
  createServiceStorageClient: mocks.serviceStorage,
}));

import {
  COMPANY_DELETION_ATTEMPT_EXPIRED,
  COMPANY_DELETION_CLEANUP_BUDGET_MS,
} from "./companyDeletionLease";
import { COMPANY_LIFECYCLE_FAILED, platformDeleteEmptyCompany } from "./companyLifecycle";
import {
  ADMIN_ID,
  BEGUN,
  COMPANY_ID,
  ENDED,
  NOW,
  lifecycleFakes,
} from "./companyLifecycle.testkit";
import {
  COMPANY_STORAGE_CLEANUP_FAILED,
  PRIVATE_COMPANY_STORAGE_BUCKETS,
  PUBLIC_COMPANY_STORAGE_BUCKETS,
} from "./companyStorageCleanup";

const { primeSignedInAdmin, installRpc, installFakeStorage } = lifecycleFakes(mocks);

describe("the platform company deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    primeSignedInAdmin();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("platformDeleteEmptyCompany", () => {
    it.each([
      "COMPANY_NOT_SUSPENDED",
      "COMPANY_NOT_EMPTY",
      "CONFIRM_NAME_MISMATCH",
      "PLATFORM_ACTOR_REQUIRED",
    ])("stops at a %s refusal of the begin function before touching storage", async (code) => {
      installRpc({ platform_begin_company_deletion: { data: null, error: { message: code } } });
      installFakeStorage();

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(code));
      expect(mocks.storageFrom).not.toHaveBeenCalled();
      expect(mocks.rpc).not.toHaveBeenCalledWith(
        "platform_delete_empty_company",
        expect.anything(),
      );
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("keeps the deletion started and skips the delete when a public file cannot be removed", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      const calls = installFakeStorage(["landing"], order);
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(COMPANY_STORAGE_CLEANUP_FAILED));

      expect(order[0]).toBe("rpc:platform_begin_company_deletion");
      expect(order).not.toContain("rpc:platform_delete_empty_company");
      expect(order).not.toContain("rpc:platform_cancel_company_deletion");
      const touched = [...new Set(calls.map((call) => call.bucket))].sort();
      expect(touched).toEqual([...PUBLIC_COMPANY_STORAGE_BUCKETS].sort());
      expect(log).toHaveBeenCalledWith(COMPANY_STORAGE_CLEANUP_FAILED, {
        bucket: "landing",
        companyId: COMPANY_ID,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("signed-url secret");
      // Every request got an answer, an error one too, so the attempt is ended.
      expect(order.at(-1)).toBe("rpc:platform_end_company_deletion_attempt");
      expect(mocks.rpc).toHaveBeenCalledWith("platform_end_company_deletion_attempt", {
        p_company_id: COMPANY_ID,
        p_attempt_at: NOW,
      });
    });

    /** `fetch` لخادم تخزين لا يرد أبداً؛ لا ينتهي الطلب إلا بقطع الميزانية له. */
    const neverAnswers = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    /** `fetch` يجيب القائمة بنجاح ويجيب الحذف بـ 504 من بوابة، والتخزين ربما ما زال يحذف. */
    const gatewayTimesOutRemove = async (url: string) =>
      new Response(null, { status: url.includes("/remove") ? 504 : 200 });

    it.each([
      {
        scenario: "a list request still unanswered at the end of the budget",
        storageFetch: neverAnswers,
        refusal: COMPANY_DELETION_ATTEMPT_EXPIRED,
      },
      {
        scenario: "a remove request answered 504 by a gateway",
        storageFetch: gatewayTimesOutRemove,
        refusal: COMPANY_STORAGE_CLEANUP_FAILED,
      },
    ])("leaves the attempt open after $scenario", async ({ storageFetch, refusal }) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      vi.stubGlobal("fetch", vi.fn(storageFetch));
      /** يرسل طلب تخزين عبر `fetch` المحدود الذي أعطته المحاولة لعميل التخزين. */
      const send = async (url: string) => {
        const [boundedFetch] = mocks.serviceStorage.mock.calls[0] as [typeof fetch];
        try {
          return (await boundedFetch(url)).ok;
        } catch {
          return false;
        }
      };
      mocks.storageFrom.mockImplementation((bucket: string) => ({
        list: vi.fn(async (folder: string) =>
          (await send(`https://storage.example.test/object/list/${bucket}`))
            ? {
                data: folder.includes(".") ? [] : [{ id: "file-1", name: "logo.png" }],
                error: null,
              }
            : { data: null, error: { message: "list failed" } },
        ),
        remove: vi.fn(async () =>
          (await send(`https://storage.example.test/object/remove/${bucket}`))
            ? { data: [], error: null }
            : { data: null, error: { message: "remove failed" } },
        ),
      }));

      const attempt = platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" });
      const refused = expect(attempt).rejects.toThrow(new Error(refusal));
      await vi.advanceTimersByTimeAsync(COMPANY_DELETION_CLEANUP_BUDGET_MS);
      await refused;

      // No end call, so the attempt stays open and cancel stays refused as
      // busy (companyDeletionLease.sqltest.ts) until it is stale.
      expect(order).toEqual(["rpc:platform_begin_company_deletion"]);
    });

    it("begins, removes public files, deletes, then removes private files, passing the name as typed", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_delete_empty_company: { data: null, error: null },
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      const calls = installFakeStorage([], order);

      await platformDeleteEmptyCompany({
        companyId: COMPANY_ID.toUpperCase(),
        confirmName: "\u00a0أكمي ",
      });

      const expectedArgs = {
        p_company_id: COMPANY_ID.toUpperCase(),
        p_confirm_name: "\u00a0أكمي ",
        p_actor_id: ADMIN_ID,
      };
      expect(mocks.rpc).toHaveBeenCalledWith("platform_begin_company_deletion", expectedArgs);
      expect(mocks.rpc).toHaveBeenCalledWith("platform_delete_empty_company", {
        ...expectedArgs,
        p_attempt_at: NOW,
      });
      expect(mocks.from).not.toHaveBeenCalled();
      const beginAt = order.indexOf("rpc:platform_begin_company_deletion");
      const deleteAt = order.indexOf("rpc:platform_delete_empty_company");
      expect(beginAt).toBe(0);
      for (const bucket of PUBLIC_COMPANY_STORAGE_BUCKETS) {
        expect(order.indexOf(`remove:${bucket}`)).toBeGreaterThan(beginAt);
        expect(order.indexOf(`remove:${bucket}`)).toBeLessThan(deleteAt);
      }
      // The row is gone after the delete: no attempt to end, private cleanup next.
      expect(order).not.toContain("rpc:platform_end_company_deletion_attempt");
      expect(order.slice(deleteAt + 1)).toEqual(
        PRIVATE_COMPANY_STORAGE_BUCKETS.map((bucket) => `remove:${bucket}`),
      );
      // An upper-case id still walks the lower-case folder uploads write to.
      expect(calls).toContainEqual({
        bucket: "branding",
        method: "remove",
        arg: [`companies/${COMPANY_ID}/logo.png`],
      });
    });

    it("stops issuing storage calls once the attempt's cleanup budget is spent, and skips the delete", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      const calls = installFakeStorage([], order);
      const now = vi.spyOn(Date, "now");
      now.mockReturnValueOnce(0).mockReturnValue(COMPANY_DELETION_CLEANUP_BUDGET_MS);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(COMPANY_DELETION_ATTEMPT_EXPIRED));
      expect(calls).toEqual([]);
      // No request was sent, so none is unanswered and the attempt is ended.
      expect(order).toEqual([
        "rpc:platform_begin_company_deletion",
        "rpc:platform_end_company_deletion_attempt",
      ]);
      now.mockRestore();
    });

    it("skips the delete when public cleanup returns after the budget, and ends the answered attempt", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_delete_empty_company: { data: null, error: null },
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      installFakeStorage([], order);
      const lastPublicBucket = PUBLIC_COMPANY_STORAGE_BUCKETS.at(-1);
      let clock = 0;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const fakeBucket = mocks.storageFrom.getMockImplementation()!;
      mocks.storageFrom.mockImplementation((bucket: string) => {
        const real = fakeBucket(bucket);
        return {
          ...real,
          remove: async (paths: string[]) => {
            const answer = await real.remove(paths);
            if (bucket === lastPublicBucket) clock = COMPANY_DELETION_CLEANUP_BUDGET_MS;
            return answer;
          },
        };
      });

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(COMPANY_DELETION_ATTEMPT_EXPIRED));

      expect(order).not.toContain("rpc:platform_delete_empty_company");
      expect(order.at(-1)).toBe("rpc:platform_end_company_deletion_attempt");
      for (const bucket of PRIVATE_COMPANY_STORAGE_BUCKETS) {
        expect(order).not.toContain(`remove:${bucket}`);
      }
    });

    it("touches no file when begin returns no attempt time", async () => {
      installRpc({
        platform_begin_company_deletion: {
          data: { company_id: COMPANY_ID, deletion_started_at: NOW, deletion_attempt_at: null },
          error: null,
        },
      });
      installFakeStorage();

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(COMPANY_LIFECYCLE_FAILED));
      expect(mocks.storageFrom).not.toHaveBeenCalled();
    });

    it("still succeeds when a private file cannot be removed after the delete", async () => {
      installRpc({
        platform_begin_company_deletion: BEGUN,
        platform_delete_empty_company: { data: null, error: null },
      });
      installFakeStorage(["backups"]);
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).resolves.toEqual({ companyId: COMPANY_ID });
      expect(log).toHaveBeenCalledWith(COMPANY_STORAGE_CLEANUP_FAILED, {
        bucket: "backups",
        companyId: COMPANY_ID,
      });
    });

    it("passes a refusal of the delete function on as its code and skips private cleanup", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_delete_empty_company: {
            data: null,
            error: { message: "COMPANY_DELETION_NOT_STARTED" },
          },
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      installFakeStorage([], order);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error("COMPANY_DELETION_NOT_STARTED"));
      for (const bucket of PRIVATE_COMPANY_STORAGE_BUCKETS) {
        expect(order).not.toContain(`remove:${bucket}`);
      }
    });
  });
});
