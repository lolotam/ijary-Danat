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
import {
  COMPANY_LIFECYCLE_FAILED,
  platformArchiveCompany,
  platformCancelCompanyDeletion,
  platformDeleteEmptyCompany,
  platformGetCompanyDeletion,
  platformRestoreCompany,
} from "./companyLifecycle";
import {
  COMPANY_STORAGE_CLEANUP_FAILED,
  PRIVATE_COMPANY_STORAGE_BUCKETS,
  PUBLIC_COMPANY_STORAGE_BUCKETS,
} from "./companyStorageCleanup";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "aaaaaaaa-2222-4222-8222-222222222222";
const NOW = "2026-02-01T00:00:00.000Z";

/** عدّادات شركة فارغة كما تعيدها `company_delete_blockers`. */
const SQL_NO_BLOCKERS = {
  contracts: 0,
  invoices: 0,
  concession_invoices: 0,
  payments: 0,
  payment_requests: 0,
  expenses: 0,
  salaries: 0,
  renter_history: 0,
};

/** صف شركة موقوفة لم يبدأ حذفها. */
const SUSPENDED_COMPANY = { status: "suspended", deletion_started_at: null };

/** ردّ دالة بدء الحذف أو إلغائه حين تنجح. */
const BEGUN = {
  data: { company_id: COMPANY_ID, deletion_started_at: NOW, deletion_attempt_at: NOW },
  error: null,
};

/** ردّ دالة إغلاق محاولة الحذف حين تغلقها. */
const ENDED = { data: true, error: null };

/** نتيجة استدعاء RPC وهمي. */
type RpcResult = { data: unknown; error: { message: string } | null };

/**
 * يثبّت RPC وهمياً يجيب كل دالة باسمها، ويسجّل ترتيب الاستدعاءات.
 *
 * A function with no answer fails the test loudly instead of returning
 * `undefined`, so an unexpected database call cannot pass unnoticed.
 */
function installRpc(answers: Record<string, RpcResult>, order: string[] = []): void {
  mocks.rpc.mockImplementation(async (name: string) => {
    order.push(`rpc:${name}`);
    const answer = answers[name];
    if (!answer) throw new Error(`unexpected rpc ${name}`);
    return answer;
  });
}

/** يثبّت قراءة صف الشركة (الحالة وعلامة الحذف) كما تقرؤه منطقة الحذف. */
function installCompanyRow(row: Record<string, unknown> | null): void {
  mocks.from.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: row, error: null }));
    return chain;
  });
}

/** عملية تخزين سجّلها التخزين الوهمي. */
interface StorageCall {
  bucket: string;
  method: "list" | "remove";
  arg: unknown;
}

/**
 * يثبّت تخزيناً وهمياً: ملف واحد تحت مجلد الشركة بالحروف الصغيرة في كل حاوية.
 *
 * Buckets in `failingBuckets` answer their remove with an error whose text
 * must never reach a log. Removes are appended to `order`, beside the RPCs.
 */
function installFakeStorage(failingBuckets: readonly string[] = [], order: string[] = []) {
  const calls: StorageCall[] = [];
  mocks.storageFrom.mockImplementation((bucket: string) => ({
    list: vi.fn(async (folder: string) => {
      calls.push({ bucket, method: "list", arg: folder });
      return {
        data: folder === `companies/${COMPANY_ID}` ? [{ id: "file-1", name: "logo.png" }] : [],
        error: null,
      };
    }),
    remove: vi.fn(async (paths: string[]) => {
      calls.push({ bucket, method: "remove", arg: paths });
      order.push(`remove:${bucket}`);
      return {
        data: [],
        error: failingBuckets.includes(bucket) ? { message: "signed-url secret" } : null,
      };
    }),
  }));
  return calls;
}

describe("the platform company lifecycle operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");

    const token = `header.${Buffer.from(
      JSON.stringify({ sub: ADMIN_ID, aal: "aal2" }),
      "utf8",
    ).toString("base64url")}.signature`;
    mocks.getRequest.mockReturnValue({
      headers: {
        get: (name: string) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
      },
    });
    mocks.createClient.mockReturnValue({ rpc: mocks.callerRpc });
    mocks.callerRpc.mockResolvedValue({ data: true, error: null });
    mocks.serviceStorage.mockImplementation(() => ({ from: mocks.storageFrom }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("platformArchiveCompany", () => {
    it("refuses an archive without a reason and calls nothing", async () => {
      installRpc({});

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "   " }),
      ).rejects.toThrow();
      expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it("archives through the audited database function and writes no table itself", async () => {
      installRpc({
        platform_archive_company: {
          data: { company_id: COMPANY_ID, status: "suspended", archived_at: NOW },
          error: null,
        },
      });

      const result = await platformArchiveCompany({
        companyId: COMPANY_ID,
        reason: " انتهى التعاقد ",
      });

      expect(result).toEqual({ companyId: COMPANY_ID, archivedAt: NOW });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_archive_company", {
        p_company_id: COMPANY_ID,
        p_reason: "انتهى التعاقد",
        p_actor_id: ADMIN_ID,
      });
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("passes a known database refusal on as its code", async () => {
      installRpc({
        platform_archive_company: { data: null, error: { message: "PLATFORM_ACTOR_REQUIRED" } },
      });

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "سبب" }),
      ).rejects.toThrow(new Error("PLATFORM_ACTOR_REQUIRED"));
    });

    it("hides the text of an unexpected database failure behind one code", async () => {
      installRpc({
        platform_archive_company: { data: null, error: { message: "relation x: secret detail" } },
      });

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "سبب" }),
      ).rejects.toThrow(new Error(COMPANY_LIFECYCLE_FAILED));
    });
  });

  describe("platformRestoreCompany", () => {
    it("restores through the audited database function and returns the new status", async () => {
      installRpc({
        platform_restore_company: {
          data: { company_id: COMPANY_ID, status: "active", archived_at: null },
          error: null,
        },
      });

      await expect(platformRestoreCompany({ companyId: COMPANY_ID })).resolves.toEqual({
        companyId: COMPANY_ID,
        status: "active",
      });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_restore_company", {
        p_company_id: COMPANY_ID,
        p_actor_id: ADMIN_ID,
      });
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("passes a refusal during a deletion in progress on as its code", async () => {
      installRpc({
        platform_restore_company: {
          data: null,
          error: { message: "COMPANY_DELETION_IN_PROGRESS" },
        },
      });

      await expect(platformRestoreCompany({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error("COMPANY_DELETION_IN_PROGRESS"),
      );
    });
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

    it("leaves the attempt open when a storage request is still unanswered at the end of the budget", async () => {
      vi.useFakeTimers();
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_end_company_deletion_attempt: ENDED,
        },
        order,
      );
      // The storage server never answers; only the budget's abort ends the request.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            }),
        ),
      );
      mocks.storageFrom.mockImplementation(() => ({
        list: vi.fn(async () => {
          const [boundedFetch] = mocks.serviceStorage.mock.calls[0] as [typeof fetch];
          try {
            await boundedFetch("https://storage.example.test/object/list/branding");
            return { data: [], error: null };
          } catch {
            return { data: null, error: { message: "aborted" } };
          }
        }),
      }));

      const attempt = platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" });
      const refused = expect(attempt).rejects.toThrow(new Error(COMPANY_DELETION_ATTEMPT_EXPIRED));
      await vi.advanceTimersByTimeAsync(COMPANY_DELETION_CLEANUP_BUDGET_MS);
      await refused;

      expect(order).toEqual(["rpc:platform_begin_company_deletion"]);
    });

    it("begins, removes public files, deletes, then removes private files, passing the name as typed", async () => {
      const order: string[] = [];
      installRpc(
        {
          platform_begin_company_deletion: BEGUN,
          platform_delete_empty_company: { data: null, error: null },
          platform_end_company_deletion_attempt: { data: false, error: null },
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
      for (const bucket of PRIVATE_COMPANY_STORAGE_BUCKETS) {
        expect(order.indexOf(`remove:${bucket}`)).toBeGreaterThan(deleteAt);
      }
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
        platform_end_company_deletion_attempt: { data: false, error: null },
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

  describe("platformCancelCompanyDeletion", () => {
    it("cancels through the audited database function", async () => {
      installRpc({ platform_cancel_company_deletion: BEGUN });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).resolves.toEqual({
        companyId: COMPANY_ID,
      });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_cancel_company_deletion", {
        p_company_id: COMPANY_ID,
        p_actor_id: ADMIN_ID,
      });
    });

    it("passes the refusal of a cancel during an open attempt on as its code", async () => {
      installRpc({
        platform_cancel_company_deletion: {
          data: null,
          error: { message: "COMPANY_DELETION_BUSY" },
        },
      });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error("COMPANY_DELETION_BUSY"),
      );
    });

    it("hides the text of an unexpected failure behind one code", async () => {
      installRpc({
        platform_cancel_company_deletion: { data: null, error: { message: "secret detail" } },
      });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error(COMPANY_LIFECYCLE_FAILED),
      );
    });
  });

  describe("platformGetCompanyDeletion", () => {
    it.each([
      ["a suspended company with no records", SUSPENDED_COMPANY, SQL_NO_BLOCKERS, true],
      [
        "a suspended company with a concession invoice",
        SUSPENDED_COMPANY,
        { ...SQL_NO_BLOCKERS, concession_invoices: 1 },
        false,
      ],
      [
        "a suspended company with renter messages",
        SUSPENDED_COMPANY,
        { ...SQL_NO_BLOCKERS, renter_history: 2 },
        false,
      ],
      [
        "an empty active company",
        { ...SUSPENDED_COMPANY, status: "active" },
        SQL_NO_BLOCKERS,
        false,
      ],
    ] as const)("answers %s", async (_label, row, blockers, canDelete) => {
      installCompanyRow(row);
      installRpc({ company_delete_blockers: { data: blockers, error: null } });

      const state = await platformGetCompanyDeletion({ companyId: COMPANY_ID });
      expect(state.canDelete).toBe(canDelete);
      expect(state.blockers).toEqual({
        contracts: blockers.contracts,
        invoices: blockers.invoices,
        concessionInvoices: blockers.concession_invoices,
        payments: blockers.payments,
        paymentRequests: blockers.payment_requests,
        expenses: blockers.expenses,
        salaries: blockers.salaries,
        renterHistory: blockers.renter_history,
      });
      expect(state.deletionStartedAt).toBeNull();
    });

    it("reports a deletion in progress", async () => {
      installCompanyRow({ ...SUSPENDED_COMPANY, deletion_started_at: NOW });
      installRpc({ company_delete_blockers: { data: SQL_NO_BLOCKERS, error: null } });

      await expect(platformGetCompanyDeletion({ companyId: COMPANY_ID })).resolves.toMatchObject({
        canDelete: true,
        deletionStartedAt: NOW,
      });
    });
  });
});
