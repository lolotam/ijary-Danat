import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const serverFunction = Object.assign(
    (input: { data: unknown }) =>
      serverFunction.handler({ data: input.data, context: serverFunction.context }),
    {
      context: null as unknown,
      handler: null as unknown as (input: { data: unknown; context: unknown }) => Promise<unknown>,
    },
  );
  return {
    serverFunction,
    updateUserById: vi.fn(),
    companyRpc: vi.fn(),
    profile: null as { company_id: string } | null,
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
    return { middleware: () => ({ inputValidator: () => builder }) };
  },
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
}));

vi.mock("@/platform/authAdmin.server", () => ({
  updateAuthUserById: mocks.updateUserById,
}));
vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({ id: COMPANY }),
}));
vi.mock("@/company/companyClient.server", () => ({
  companyClient: (companyId: string) => ({
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({
          data: mocks.profile
            ? { ...mocks.profile, must_change_password: false, email: null, username: "r" }
            : null,
          error: null,
        }),
      };
      return chain;
    },
    rpc: (name: string, args: unknown) => mocks.companyRpc(companyId, name, args),
  }),
}));

import { changeOwnPassword } from "./changeOwnPassword";

const USER = "11111111-1111-1111-1111-111111111111";
const COMPANY = "33333333-3333-4333-8333-333333333333";
const ATTEMPT = "44444444-4444-4444-8444-444444444444";

/**
 * يضبط سياق الطلب الذي يمرّره وسيط المصادقة إلى الدالة.
 */
function signedInAs(claims: Record<string, unknown>) {
  mocks.serverFunction.context = { userId: USER, claims };
}

/**
 * أسماء دوال RPC التي استُدعيت بالترتيب.
 */
function rpcNames(): string[] {
  return mocks.companyRpc.mock.calls.map(([, name]) => name as string);
}

describe("changeOwnPassword (T201 F1)", () => {
  beforeEach(() => {
    mocks.profile = { company_id: COMPANY };
    mocks.updateUserById.mockReset().mockResolvedValue({ data: {}, error: null });
    mocks.companyRpc
      .mockReset()
      .mockImplementation(async (_company: string, name: string) =>
        name === "reserve_password_write"
          ? { data: ATTEMPT, error: null }
          : { data: true, error: null },
      );
  });

  it("changes the signed-in user's own password under a reservation, then finalizes", async () => {
    signedInAs({ sub: USER });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).resolves.toEqual({
      ok: true,
    });
    expect(mocks.updateUserById).toHaveBeenCalledWith(USER, { password: "new-password-1" });
    expect(rpcNames()).toEqual([
      "reserve_password_write",
      "issue_password_write_permit",
      "finalize_password_reset",
    ]);
    expect(mocks.companyRpc).toHaveBeenCalledWith(COMPANY, "finalize_password_reset", {
      p_user_id: USER,
      p_attempt_id: ATTEMPT,
      p_clear_must_change: false,
    });
  });

  it("returns the RESET_CLEANUP_FAILED warning, not plain success, when the finalize fails", async () => {
    signedInAs({ sub: USER });
    mocks.companyRpc.mockImplementation(async (_company: string, name: string) => {
      if (name === "reserve_password_write") return { data: ATTEMPT, error: null };
      if (name === "finalize_password_reset") return { data: null, error: { message: "down" } };
      return { data: true, error: null };
    });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).resolves.toEqual({
      ok: true,
      warning: "RESET_CLEANUP_FAILED",
    });
    expect(mocks.updateUserById).toHaveBeenCalledTimes(1);
  });

  it("answers PASSWORD_WRITE_BUSY and writes nothing when the permit is refused", async () => {
    signedInAs({ sub: USER });
    mocks.companyRpc.mockImplementation(async (_company: string, name: string) => {
      if (name === "reserve_password_write") return { data: ATTEMPT, error: null };
      if (name === "issue_password_write_permit") return { data: false, error: null };
      return { data: true, error: null };
    });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).resolves.toEqual({
      ok: false,
      error: "PASSWORD_WRITE_BUSY",
    });
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("refuses a support session and changes nothing", async () => {
    signedInAs({ sub: USER, impersonator: "22222222-2222-2222-2222-222222222222" });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).rejects.toThrow(
      "SUPPORT_SESSION_FORBIDDEN",
    );
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("refuses an account outside the request company before any write", async () => {
    signedInAs({ sub: USER });
    mocks.profile = { company_id: "55555555-5555-4555-8555-555555555555" };

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).rejects.toThrow(
      "Unauthorized",
    );
    expect(mocks.companyRpc).not.toHaveBeenCalled();
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("answers PASSWORD_WRITE_BUSY while a recovery of the account is in flight", async () => {
    signedInAs({ sub: USER });
    mocks.companyRpc.mockResolvedValue({ data: null, error: null });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).resolves.toEqual({
      ok: false,
      error: "PASSWORD_WRITE_BUSY",
    });
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("surfaces a GoTrue refusal and releases its own reservation", async () => {
    signedInAs({ sub: USER });
    mocks.updateUserById.mockResolvedValue({
      data: null,
      error: { message: "weak password", status: 422 },
    });

    await expect(changeOwnPassword({ data: { password: "new-password-1" } })).rejects.toThrow(
      "weak password",
    );
    expect(rpcNames()).toEqual([
      "reserve_password_write",
      "issue_password_write_permit",
      "revoke_password_write_permit",
      "release_password_reset_inflight",
    ]);
  });
});
