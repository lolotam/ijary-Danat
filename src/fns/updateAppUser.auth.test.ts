import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * اختبارات كتابات حساب GoTrue في تعديل المستخدم: البريد وكلمة المرور تحت حجز الكتابة (D7).
 *
 * Split out of `updateAppUser.test.ts` to keep each file under the size
 * ceiling; the mocks and `callUpdate` mirror that file's.
 */

const mocks = vi.hoisted(() => {
  const serverFunction = Object.assign(
    (data: unknown) => serverFunction.handler({ data, context: serverFunction.context }),
    {
      context: null as unknown,
      handler: null as unknown as (input: { data: unknown; context: unknown }) => Promise<unknown>,
    },
  );
  return {
    serverFunction,
    from: vi.fn(),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    updateUserById: vi.fn(),
  };
});

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const builder = {
      handler: (handler: typeof mocks.serverFunction.handler) => {
        mocks.serverFunction.handler = handler;
        return mocks.serverFunction;
      },
    };
    return {
      middleware: () => ({ inputValidator: () => builder, validator: () => builder }),
    };
  },
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
}));

vi.mock("@/platform/authAdmin.server", () => ({
  updateAuthUserById: mocks.updateUserById,
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: () => ({ from: mocks.from, rpc: mocks.rpc }),
  serverCompanyClient: (companyId?: string | null) => ({
    companyId: companyId ?? "11111111-1111-4111-8111-111111111111",
    client: { from: mocks.from, rpc: mocks.rpc },
  }),
}));

vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: "11111111-1111-4111-8111-111111111111",
    slug: "danat",
    status: "active",
    host: "danat.localhost",
  }),
}));

import { updateAppUser } from "./updateAppUser";
import { parseUserConflict } from "@/lib/userConflicts";

const PASSWORD_ATTEMPT = "44444444-4444-4444-8444-444444444444";
const USER = "11111111-1111-1111-1111-111111111111";
const ADMIN = "22222222-2222-2222-2222-222222222222";

/**
 * يستدعي دالة الخادم بسياق مدير الشركة (أو بدونه) وبيانات الحفظ المعطاة.
 */
function callUpdate(data: Record<string, unknown>, isAdmin = true) {
  const fn = updateAppUser as unknown as typeof mocks.serverFunction;
  fn.context = {
    supabase: { rpc: vi.fn().mockResolvedValue({ data: isAdmin, error: null }) },
    userId: ADMIN,
  };
  return fn({ userId: USER, ...data });
}

/**
 * يقيم جدول «profiles» بسلسلة القراءة والفحص الكاملة ويسجّل كل كتابة عليه،
 * لحسم معالجة البريد من الطرفين.
 *
 * What lands in the profile (the real address) and what reaches the auth
 * helper (the change signal whose synthetic replacement is the helper's job)
 * are asserted separately.
 */
function stubProfiles(options: {
  emailOwners?: Array<{ display_name: string }>;
  updateError?: { code: string; message: string };
}) {
  const profileUpdates: Record<string, unknown>[] = [];
  mocks.from.mockImplementation((table: string) => {
    if (table === "profiles") {
      return {
        select: () => {
          const chain: Record<string, unknown> = {
            single: async () => ({ data: { tenant_id: null }, error: null }),
            eq: () => chain,
            neq: () => ({ limit: async () => ({ data: [], error: null }) }),
            limit: async () => ({ data: options.emailOwners ?? [], error: null }),
          };
          return { eq: () => chain };
        },
        update: (payload: Record<string, unknown>) => {
          profileUpdates.push(payload);
          return {
            eq: async () => ({ error: options.updateError ? { ...options.updateError } : null }),
          };
        },
      };
    }
    return {};
  });
  return { profileUpdates };
}

describe("updateAppUser email handling", () => {
  beforeEach(() => {
    mocks.from.mockReset();
    mocks.rpc.mockReset().mockResolvedValue({ data: null, error: null });
    mocks.updateUserById.mockReset().mockResolvedValue({ data: {}, error: null });
  });

  it("writes the sent address to the profile and re-keys the login through the auth helper", async () => {
    const { profileUpdates } = stubProfiles({});

    await expect(callUpdate({ email: "New@Example.com" })).resolves.toEqual({
      updated: true,
      userId: USER,
      tenantContactSynced: true,
    });
    expect(profileUpdates).toEqual([{ email: "new@example.com" }]);
    // The helper replaces this value with the account's synthetic address
    // before GoTrue sees it; sending it is what triggers the re-key.
    expect(mocks.updateUserById).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ email: "new@example.com" }),
    );
  });

  it("a username-only save leaves the stored address alone but still re-keys the login", async () => {
    // The old mapping wrote `<username>@users.local` over the profile's real
    // address on every rename — the synthetic auth email makes that both
    // unnecessary and wrong: the profile holds contact addresses only.
    const { profileUpdates } = stubProfiles({});

    await expect(callUpdate({ username: "renamed.user" })).resolves.toEqual({
      updated: true,
      userId: USER,
      tenantContactSynced: true,
    });
    expect(profileUpdates).toEqual([{ username: "renamed.user" }]);
    expect(mocks.updateUserById).toHaveBeenCalled();
  });

  it("explains an email clash from the profile write instead of the raw constraint", async () => {
    stubProfiles({
      emailOwners: [{ display_name: "Faisal" }],
      updateError: {
        code: "23505",
        message:
          'duplicate key value violates unique constraint "profiles_company_email_lower_idx"',
      },
    });

    const error = (await callUpdate({ email: "new@example.com" }).catch(
      (e: unknown) => e,
    )) as Error;

    expect(parseUserConflict(error.message)).toEqual({
      kind: "email",
      value: "new@example.com",
      owner: "Faisal",
    });
  });
});

describe("updateAppUser password write", () => {
  beforeEach(() => {
    mocks.from.mockReset();
    mocks.rpc
      .mockReset()
      .mockImplementation(async (name: string) =>
        name === "reserve_password_write"
          ? { data: PASSWORD_ATTEMPT, error: null }
          : { data: true, error: null },
      );
    mocks.updateUserById.mockReset().mockResolvedValue({ data: {}, error: null });
  });

  it("reserves, takes the permit, writes once, then finalizes", async () => {
    stubProfiles({});

    await callUpdate({ password: "new-password-123" });

    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
      "reserve_password_write",
      "issue_password_write_permit",
      "finalize_password_reset",
      "write_audit",
    ]);
    expect(mocks.rpc).toHaveBeenCalledWith("finalize_password_reset", {
      p_user_id: USER,
      p_attempt_id: PASSWORD_ATTEMPT,
      p_clear_must_change: false,
    });
    expect(mocks.updateUserById).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.updateUserById.mock.invocationCallOrder[0],
    );
    expect(mocks.rpc.mock.invocationCallOrder[2]).toBeGreaterThan(
      mocks.updateUserById.mock.invocationCallOrder[0],
    );
  });

  it("fails with PASSWORD_WRITE_BUSY before any GoTrue write while a recovery is in flight", async () => {
    stubProfiles({});
    mocks.rpc.mockResolvedValue({ data: null, error: null });

    await expect(callUpdate({ password: "new-password-123" })).rejects.toThrow(
      "PASSWORD_WRITE_BUSY",
    );
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("fails with PASSWORD_WRITE_BUSY and writes nothing when the permit is refused", async () => {
    stubProfiles({});
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "reserve_password_write") return { data: PASSWORD_ATTEMPT, error: null };
      if (name === "issue_password_write_permit") return { data: false, error: null };
      return { data: true, error: null };
    });

    await expect(callUpdate({ password: "new-password-123" })).rejects.toThrow(
      "PASSWORD_WRITE_BUSY",
    );
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("fails the save and frees the reservation when GoTrue refuses the password", async () => {
    stubProfiles({});
    mocks.updateUserById.mockResolvedValue({
      data: null,
      error: { message: "Password is too weak", status: 422 },
    });

    await expect(callUpdate({ password: "new-password-123" })).rejects.toThrow();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toContain("release_password_reset_inflight");
    expect(mocks.rpc).not.toHaveBeenCalledWith("write_audit", expect.anything());
  });

  it("keeps the change but warns RESET_CLEANUP_FAILED and audits it when the finalize fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubProfiles({});
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "reserve_password_write") return { data: PASSWORD_ATTEMPT, error: null };
      if (name === "finalize_password_reset") return { data: null, error: { message: "down" } };
      return { data: true, error: null };
    });

    await expect(callUpdate({ password: "new-password-123" })).resolves.toMatchObject({
      updated: true,
      warning: "RESET_CLEANUP_FAILED",
    });
    const audit = mocks.rpc.mock.calls.find(([name]) => name === "write_audit");
    expect(JSON.stringify(audit)).toContain("cleanup_failed");
    expect(JSON.stringify(audit)).not.toContain("new-password-123");
  });

  it("leaves reset links and codes alone when the password is not sent", async () => {
    stubProfiles({});

    await callUpdate({ displayName: "New Name" });

    expect(mocks.rpc).not.toHaveBeenCalledWith("finalize_password_reset", expect.anything());
    expect(mocks.rpc).not.toHaveBeenCalledWith("reserve_password_write", expect.anything());
  });
});
