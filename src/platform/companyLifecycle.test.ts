import { beforeEach, describe, expect, it, vi } from "vitest";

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
  platformArchiveCompany,
  platformDeleteEmptyCompany,
  platformGetCompanyDeletion,
  platformRestoreCompany,
} from "./companyLifecycle";
import { COMPANY_STORAGE_CLEANUP_FAILED } from "./companyStorageCleanup";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-02-01T00:00:00.000Z";

/** كتابة واحدة سجّلها الاستعلام الوهمي. */
interface RecordedWrite {
  table: string;
  method: string;
  payload?: unknown;
}

/**
 * يثبّت جدول شركات وهمياً: القراءة تعيد `row`، والتحديث يعيد الصف بعد الدمج.
 *
 * Every write is recorded, the audit insert included, so a test can say what
 * reached the database and what did not.
 */
function installFakeDatabase(row: Record<string, unknown> | null): RecordedWrite[] {
  const writes: RecordedWrite[] = [];
  mocks.from.mockImplementation((table: string) => {
    let patch: Record<string, unknown> | null = null;
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "insert", "update", "eq"]) {
      chain[method] = vi.fn((...args: unknown[]) => {
        if (method === "insert" || method === "update") {
          writes.push({ table, method, payload: args[0] });
          if (method === "update") patch = args[0] as Record<string, unknown>;
        }
        return chain;
      });
    }
    const result = () =>
      Promise.resolve({ data: row && patch ? { ...row, ...patch } : row, error: null });
    chain.single = vi.fn(result);
    chain.maybeSingle = vi.fn(result);
    chain.then = (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve({ data: null, error: null }).then(onFulfilled);
    return chain;
  });
  return writes;
}

/** يثبّت تخزيناً وهمياً: ملف واحد تحت مجلد الشركة في كل حاوية. */
function installFakeStorage(removeError: { message: string } | null = null): void {
  mocks.storageFrom.mockImplementation(() => ({
    list: vi.fn(async (folder: string) => ({
      data: folder.endsWith(COMPANY_ID) ? [{ id: "file-1", name: "logo.png" }] : [],
      error: null,
    })),
    remove: vi.fn(async () => ({ data: [], error: removeError })),
  }));
}

/** صف شركة نشطة غير مؤرشفة. */
const ACTIVE_COMPANY = {
  id: COMPANY_ID,
  status: "active",
  suspended_at: null,
  suspended_reason: null,
  suspended_by: null,
  archived_at: null,
  archived_by: null,
};

/** صف شركة مؤرشفة. */
const ARCHIVED_COMPANY = {
  ...ACTIVE_COMPANY,
  status: "suspended",
  suspended_at: NOW,
  suspended_reason: "انتهى التعاقد",
  suspended_by: ADMIN_ID,
  archived_at: NOW,
  archived_by: ADMIN_ID,
};

describe("the platform company lifecycle operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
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

  describe("platformArchiveCompany", () => {
    it("refuses an archive without a reason and writes nothing", async () => {
      const writes = installFakeDatabase(ACTIVE_COMPANY);

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "   " }),
      ).rejects.toThrow();
      expect(writes).toEqual([]);
    });

    it("suspends and archives the company and audits the change", async () => {
      const writes = installFakeDatabase(ACTIVE_COMPANY);

      await platformArchiveCompany({ companyId: COMPANY_ID, reason: " انتهى التعاقد " });

      expect(writes.find((w) => w.table === "companies")?.payload).toEqual({
        status: "suspended",
        suspended_at: NOW,
        suspended_reason: "انتهى التعاقد",
        suspended_by: ADMIN_ID,
        archived_at: NOW,
        archived_by: ADMIN_ID,
      });
      expect(writes.find((w) => w.table === "platform_audit_log")?.payload).toMatchObject({
        action: "company.archive",
        before: { status: "active", archived_at: null },
        after: { status: "suspended", archived_at: NOW },
      });
    });
  });

  describe("platformRestoreCompany", () => {
    it("clears the archive and suspension columns, reactivates, and audits", async () => {
      const writes = installFakeDatabase(ARCHIVED_COMPANY);

      const result = await platformRestoreCompany({ companyId: COMPANY_ID });

      expect(result.status).toBe("active");
      expect(writes.find((w) => w.table === "companies")?.payload).toEqual({
        status: "active",
        suspended_at: null,
        suspended_reason: null,
        suspended_by: null,
        archived_at: null,
        archived_by: null,
      });
      expect(writes.find((w) => w.table === "platform_audit_log")?.payload).toMatchObject({
        action: "company.restore",
      });
    });

    it("leaves a company that is not archived untouched", async () => {
      const writes = installFakeDatabase(ACTIVE_COMPANY);

      await platformRestoreCompany({ companyId: COMPANY_ID });

      expect(writes).toEqual([]);
    });
  });

  describe("platformDeleteEmptyCompany", () => {
    it.each([
      "COMPANY_NOT_FOUND",
      "COMPANY_NOT_SUSPENDED",
      "COMPANY_NOT_EMPTY",
      "CONFIRM_NAME_MISMATCH",
    ])("turns the database refusal %s into its code and removes no file", async (code) => {
      installFakeStorage();
      mocks.rpc.mockResolvedValue({ data: null, error: { message: code } });

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "أكمي" }),
      ).rejects.toThrow(new Error(code));
      expect(mocks.storageFrom).not.toHaveBeenCalled();
    });

    it("calls the database with the admin as actor, then removes the company files", async () => {
      installFakeStorage();
      mocks.rpc.mockResolvedValue({ data: null, error: null });

      await platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: " أكمي " });

      expect(mocks.rpc).toHaveBeenCalledWith("platform_delete_empty_company", {
        p_company_id: COMPANY_ID,
        p_confirm_name: "أكمي",
        p_actor_id: ADMIN_ID,
      });
      const removed = mocks.storageFrom.mock.results.flatMap(
        (call) => (call.value as { remove: ReturnType<typeof vi.fn> }).remove.mock.calls,
      );
      expect(removed).toContainEqual([[`companies/${COMPANY_ID}/logo.png`]]);
    });

    it("still succeeds when the storage removal fails, and logs only the code", async () => {
      installFakeStorage({ message: "signed-url secret" });
      mocks.rpc.mockResolvedValue({ data: null, error: null });
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(
        platformDeleteEmptyCompany({ companyId: COMPANY_ID, confirmName: "أكمي" }),
      ).resolves.toEqual({ companyId: COMPANY_ID });
      expect(log).toHaveBeenCalledWith(COMPANY_STORAGE_CLEANUP_FAILED, expect.any(Object));
      expect(JSON.stringify(log.mock.calls)).not.toContain("signed-url secret");
      log.mockRestore();
    });
  });

  describe("platformGetCompanyDeletion", () => {
    it("allows the delete for a suspended company with no records", async () => {
      installFakeDatabase(ARCHIVED_COMPANY);
      mocks.rpc.mockResolvedValue({
        data: { contracts: 0, invoices: 0, payments: 0 },
        error: null,
      });

      await expect(platformGetCompanyDeletion({ companyId: COMPANY_ID })).resolves.toEqual({
        canDelete: true,
        blockers: { contracts: 0, invoices: 0, payments: 0 },
      });
    });

    it("refuses the delete for a suspended company that holds records", async () => {
      installFakeDatabase(ARCHIVED_COMPANY);
      mocks.rpc.mockResolvedValue({
        data: { contracts: 2, invoices: 0, payments: 1 },
        error: null,
      });

      const state = await platformGetCompanyDeletion({ companyId: COMPANY_ID });

      expect(state.canDelete).toBe(false);
      expect(state.blockers).toEqual({ contracts: 2, invoices: 0, payments: 1 });
    });

    it("refuses the delete for an active company even when it is empty", async () => {
      installFakeDatabase(ACTIVE_COMPANY);
      mocks.rpc.mockResolvedValue({
        data: { contracts: 0, invoices: 0, payments: 0 },
        error: null,
      });

      const state = await platformGetCompanyDeletion({ companyId: COMPANY_ID });

      expect(state.canDelete).toBe(false);
    });
  });
});
