import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callerRpc: vi.fn(),
  getRequest: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  deleteUser: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mocks.getRequest }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
    auth: {
      admin: {
        deleteUser: mocks.deleteUser,
      },
    },
  },
}));

import { OWNER_MUST_BE_ACTIVE, OWNER_MUST_BE_ADMIN, USER_NOT_FOUND } from "./companyStaffAccount";
import {
  PLATFORM_ADMIN_PROTECTED,
  platformDeleteUser,
  platformSetCompanyOwner,
} from "./companyOwner";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const PREV_OWNER_ID = "44444444-4444-4444-8444-444444444444";

interface QueryOutcome {
  data?: unknown;
  error?: { message: string } | null;
}

interface RecordedWrite {
  table: string;
  method: string;
  payload?: unknown;
}

/**
 * يثبّت قاعدة بيانات وهمية تسجّل الكتابات وتردّ على كل استعلام حسب الجدول والعملية.
 */
function installFakeDatabase(responses: Record<string, QueryOutcome | QueryOutcome[]> = {}): {
  writes: RecordedWrite[];
} {
  const writes: RecordedWrite[] = [];
  const cursors = new Map<string, number>();

  const nextOutcome = (key: string): QueryOutcome => {
    const entry = responses[key];
    if (!entry) return { data: null, error: null };
    if (!Array.isArray(entry)) return entry;
    const idx = cursors.get(key) ?? 0;
    cursors.set(key, idx + 1);
    return entry[Math.min(idx, entry.length - 1)];
  };

  mocks.from.mockImplementation((table: string) => {
    let writeMethod: string | null = null;
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "insert", "update", "delete", "eq", "maybeSingle"]) {
      chain[method] = vi.fn((...args: unknown[]) => {
        if (method === "insert" || method === "update" || method === "delete") {
          writeMethod = method;
          writes.push({ table, method, payload: args[0] });
        }
        return chain;
      });
    }
    const resolve = () => Promise.resolve(nextOutcome(`${table}:${writeMethod ?? "select"}`));
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      resolve().then(onFulfilled, onRejected);
    return chain;
  });

  return { writes };
}

describe("platform company owner operations", () => {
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
    mocks.deleteUser.mockResolvedValue({ data: null, error: null });
  });

  describe("platformSetCompanyOwner", () => {
    it("calls the RPC with actor id and maps success (audit is written inside the RPC)", async () => {
      const { writes } = installFakeDatabase();
      mocks.rpc.mockResolvedValue({ data: PREV_OWNER_ID, error: null });

      const result = await platformSetCompanyOwner({
        companyId: COMPANY_ID,
        userId: USER_ID,
      });

      expect(mocks.rpc).toHaveBeenCalledWith("platform_set_company_owner", {
        p_company_id: COMPANY_ID,
        p_user_id: USER_ID,
        p_actor_id: ADMIN_ID,
      });
      expect(result).toEqual({ userId: USER_ID, previousOwnerId: PREV_OWNER_ID });
      expect(writes.filter((w) => w.table === "platform_audit_log")).toHaveLength(0);
    });

    it.each([USER_NOT_FOUND, OWNER_MUST_BE_ADMIN, OWNER_MUST_BE_ACTIVE])(
      "maps RPC error %s to Error(code)",
      async (code) => {
        installFakeDatabase();
        mocks.rpc.mockResolvedValue({ data: null, error: { message: code } });

        await expect(
          platformSetCompanyOwner({ companyId: COMPANY_ID, userId: USER_ID }),
        ).rejects.toThrow(code);
      },
    );
  });

  describe("platformDeleteUser", () => {
    it("clears is_company_owner before GoTrue delete, deletes, and writes audit", async () => {
      const { writes } = installFakeDatabase({
        "profiles:select": [
          {
            data: {
              id: USER_ID,
              username: "owner",
              display_name: "Owner",
              is_company_owner: true,
            },
          },
          { data: null }, // post-delete survivor check
        ],
        "platform_admins:select": { data: null },
      });

      const result = await platformDeleteUser({ companyId: COMPANY_ID, userId: USER_ID });

      expect(result).toEqual({ deleted: true, userId: USER_ID });
      expect(writes).toContainEqual({
        table: "profiles",
        method: "update",
        payload: { is_company_owner: false },
      });
      expect(mocks.deleteUser).toHaveBeenCalledWith(USER_ID);
      expect(writes).toContainEqual({
        table: "platform_audit_log",
        method: "insert",
        payload: expect.objectContaining({
          action: "user.delete",
          entity_id: USER_ID,
          company_id: COMPANY_ID,
          before: {
            username: "owner",
            display_name: "Owner",
            was_company_owner: true,
          },
          after: null,
        }),
      });
    });

    it("restores is_company_owner when GoTrue deletion fails", async () => {
      const { writes } = installFakeDatabase({
        "profiles:select": {
          data: {
            id: USER_ID,
            username: "owner",
            display_name: "Owner",
            is_company_owner: true,
          },
        },
        "platform_admins:select": { data: null },
      });
      mocks.deleteUser.mockResolvedValue({ error: { message: "gotrue down" } });

      await expect(platformDeleteUser({ companyId: COMPANY_ID, userId: USER_ID })).rejects.toThrow(
        /gotrue down/,
      );

      const profileUpdates = writes.filter((w) => w.table === "profiles" && w.method === "update");
      expect(profileUpdates.map((w) => w.payload)).toEqual([
        { is_company_owner: false },
        { is_company_owner: true },
      ]);
    });

    it("throws a combined error when GoTrue deletion fails and restoring is_company_owner also fails", async () => {
      installFakeDatabase({
        "profiles:select": {
          data: {
            id: USER_ID,
            username: "owner",
            display_name: "Owner",
            is_company_owner: true,
          },
        },
        "profiles:update": [{ error: null }, { error: { message: "restore failed" } }],
        "platform_admins:select": { data: null },
      });
      mocks.deleteUser.mockResolvedValue({ error: { message: "gotrue down" } });

      const err = (await platformDeleteUser({ companyId: COMPANY_ID, userId: USER_ID }).catch(
        (e: unknown) => e,
      )) as Error;

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/gotrue down/);
      expect(err.message).toMatch(/restore failed/);
      expect(err.message).toMatch(/without a primary owner until one is set again/);
    });

    it("throws when the post-delete survivor check fails without writing an audit row", async () => {
      const { writes } = installFakeDatabase({
        "profiles:select": [
          {
            data: {
              id: USER_ID,
              username: "staff",
              display_name: "Staff",
              is_company_owner: false,
            },
          },
          { data: null, error: { message: "survivor lookup failed" } },
        ],
        "platform_admins:select": { data: null },
      });

      await expect(platformDeleteUser({ companyId: COMPANY_ID, userId: USER_ID })).rejects.toThrow(
        /survivor lookup failed/,
      );
      expect(writes.filter((w) => w.table === "platform_audit_log")).toHaveLength(0);
    });

    it("refuses deleting a platform admin account before touching GoTrue", async () => {
      installFakeDatabase({
        "profiles:select": {
          data: {
            id: USER_ID,
            username: "super",
            display_name: "Super",
            is_company_owner: false,
          },
        },
        "platform_admins:select": { data: { user_id: USER_ID } },
      });

      await expect(platformDeleteUser({ companyId: COMPANY_ID, userId: USER_ID })).rejects.toThrow(
        PLATFORM_ADMIN_PROTECTED,
      );
      expect(mocks.deleteUser).not.toHaveBeenCalled();
    });
  });
});
