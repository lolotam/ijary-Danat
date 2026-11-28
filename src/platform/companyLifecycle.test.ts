import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callerRpc: vi.fn(),
  getRequest: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  storageFrom: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mocks.getRequest }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc, storage: { from: mocks.storageFrom } },
}));

import {
  COMPANY_LIFECYCLE_FAILED,
  platformArchiveCompany,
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
const NO_BLOCKERS = { contracts: 0, invoices: 0, payments: 0, expenses: 0, salaries: 0 };

/** صف شركة موقوفة اسمها «أكمي» / Acme. */
const SUSPENDED_COMPANY = { status: "suspended", name_ar: "أكمي", name_en: "Acme" };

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

/** يثبّت قراءة صف الشركة (الحالة والاسمان) كما تقرؤه فحوص الحذف. */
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
  });

  afterEach(() => {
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
  });

  describe("platformDeleteEmptyCompany", () => {
    it.each([
      [
        "an active company",
        { ...SUSPENDED_COMPANY, status: "active" },
        NO_BLOCKERS,
        "أكمي",
        "COMPANY_NOT_SUSPENDED",
      ],
      [
        "a company with an expense",
        SUSPENDED_COMPANY,
        { ...NO_BLOCKERS, expenses: 1 },
        "أكمي",
        "COMPANY_NOT_EMPTY",
      ],
      [
        "a company with a salary",
        SUSPENDED_COMPANY,
        { ...NO_BLOCKERS, salaries: 2 },
        "أكمي",
        "COMPANY_NOT_EMPTY",
      ],
      ["a wrong name", SUSPENDED_COMPANY, NO_BLOCKERS, "Acm", "CONFIRM_NAME_MISMATCH"],
    ] as const)(
      "refuses %s before touching storage or the delete function",
      async (_label, row, blockers, confirmName, code) => {
        installCompanyRow(row);
        installRpc({ company_delete_blockers: { data: blockers, error: null } });
        installFakeStorage();

        await expect(
          platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName }),
        ).rejects.toThrow(new Error(code));
        expect(mocks.storageFrom).not.toHaveBeenCalled();
        expect(mocks.rpc).not.toHaveBeenCalledWith(
          "platform_delete_empty_company",
          expect.anything(),
        );
      },
    );

    it("aborts with a retryable code before the database when a public file cannot be removed", async () => {
      installCompanyRow(SUSPENDED_COMPANY);
      installRpc({ company_delete_blockers: { data: NO_BLOCKERS, error: null } });
      const calls = installFakeStorage(["landing"]);
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error(COMPANY_STORAGE_CLEANUP_FAILED));

      expect(mocks.rpc).not.toHaveBeenCalledWith(
        "platform_delete_empty_company",
        expect.anything(),
      );
      const touched = [...new Set(calls.map((call) => call.bucket))].sort();
      expect(touched).toEqual([...PUBLIC_COMPANY_STORAGE_BUCKETS].sort());
      expect(log).toHaveBeenCalledWith(COMPANY_STORAGE_CLEANUP_FAILED, {
        bucket: "landing",
        companyId: COMPANY_ID,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("signed-url secret");
    });

    it("removes public files, then deletes in the database, then removes private files", async () => {
      installCompanyRow(SUSPENDED_COMPANY);
      const order: string[] = [];
      installRpc(
        {
          company_delete_blockers: { data: NO_BLOCKERS, error: null },
          platform_delete_empty_company: { data: null, error: null },
        },
        order,
      );
      const calls = installFakeStorage([], order);

      await platformDeleteEmptyCompany({
        companyId: COMPANY_ID.toUpperCase(),
        confirmName: " أكمي ",
      });

      expect(mocks.rpc).toHaveBeenCalledWith("platform_delete_empty_company", {
        p_company_id: COMPANY_ID.toUpperCase(),
        p_confirm_name: "أكمي",
        p_actor_id: ADMIN_ID,
      });
      const deleteAt = order.indexOf("rpc:platform_delete_empty_company");
      for (const bucket of PUBLIC_COMPANY_STORAGE_BUCKETS) {
        expect(order.indexOf(`remove:${bucket}`)).toBeGreaterThanOrEqual(0);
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

    it("still succeeds when a private file cannot be removed after the delete", async () => {
      installCompanyRow(SUSPENDED_COMPANY);
      installRpc({
        company_delete_blockers: { data: NO_BLOCKERS, error: null },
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

    it("passes a refusal of the database function on as its code", async () => {
      installCompanyRow(SUSPENDED_COMPANY);
      installRpc({
        company_delete_blockers: { data: NO_BLOCKERS, error: null },
        platform_delete_empty_company: { data: null, error: { message: "COMPANY_NOT_EMPTY" } },
      });
      installFakeStorage();

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "Acme" }),
      ).rejects.toThrow(new Error("COMPANY_NOT_EMPTY"));
    });
  });

  describe("platformGetCompanyDeletion", () => {
    it.each([
      ["a suspended company with no records", SUSPENDED_COMPANY, NO_BLOCKERS, true],
      [
        "a suspended company with a salary",
        SUSPENDED_COMPANY,
        { ...NO_BLOCKERS, salaries: 1 },
        false,
      ],
      ["an empty active company", { ...SUSPENDED_COMPANY, status: "active" }, NO_BLOCKERS, false],
    ] as const)("answers %s", async (_label, row, blockers, canDelete) => {
      installCompanyRow(row);
      installRpc({ company_delete_blockers: { data: blockers, error: null } });

      await expect(platformGetCompanyDeletion({ companyId: COMPANY_ID })).resolves.toEqual({
        canDelete,
        blockers,
      });
    });
  });
});
