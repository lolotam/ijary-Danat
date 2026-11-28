import { beforeEach, describe, expect, it, vi } from "vitest";

import { runWithRequestCompany, type RequestCompany } from "@/company/requestCompany.server";
import { hashRecoveryCode, normaliseRecoveryCode } from "@/lib/mfaRecoveryCode.server";

const mocks = vi.hoisted(() => {
  const regenerateFn = Object.assign(
    () => regenerateFn.handler({ data: undefined, context: regenerateFn.context }),
    {
      context: null as unknown,
      handler: null as unknown as (input: { data: unknown; context: unknown }) => Promise<unknown>,
    },
  );
  const redeemFn = Object.assign(
    (input: { data: unknown }) => redeemFn.handler({ data: input.data, context: null }),
    {
      handler: null as unknown as (input: { data: unknown; context: unknown }) => Promise<unknown>,
    },
  );

  return {
    regenerateFn,
    redeemFn,
    createClient: vi.fn(),
    getRequest: vi.fn(),
    listFactors: vi.fn(),
    deleteFactor: vi.fn(),
    getUser: vi.fn(),
    companyRpc: vi.fn(),
    callerRpc: vi.fn(),
    profilesMaybeSingle: vi.fn(),
    deleteEq: vi.fn(),
    deleteEqUser: vi.fn(),
    insertCodes: vi.fn(),
    consumeEq: vi.fn(),
    consumeMaybeSingle: vi.fn(),
    restoreEqId: vi.fn(),
  };
});

vi.mock("@tanstack/react-start", () => {
  let step = 0;
  return {
    createServerFn: () => {
      const idx = step++;
      if (idx === 0) {
        return {
          middleware: () => ({
            handler: (handler: typeof mocks.regenerateFn.handler) => {
              mocks.regenerateFn.handler = handler;
              return mocks.regenerateFn;
            },
          }),
        };
      }
      return {
        inputValidator: () => ({
          handler: (handler: typeof mocks.redeemFn.handler) => {
            mocks.redeemFn.handler = handler;
            return mocks.redeemFn;
          },
        }),
      };
    },
    createMiddleware: () => ({ server: (handler: unknown) => handler }),
  };
});

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: mocks.getRequest,
  setResponseStatus: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: mocks.createClient,
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    auth: {
      admin: {
        mfa: {
          listFactors: mocks.listFactors,
          deleteFactor: mocks.deleteFactor,
        },
      },
    },
  },
}));

import { redeemMfaRecoveryCode, regenerateMfaRecoveryCodes } from "./mfaRecoveryCodes";

const COMPANY_A: RequestCompany = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  slug: "alpha",
  status: "active",
  host: "alpha.ijary.test",
};

const PEPPER = "test-recovery-pepper";

function makeJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `header.${encoded}.signature`;
}

function stubBearerRequest(token: string | null) {
  mocks.getRequest.mockReturnValue({
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "authorization" && token ? `Bearer ${token}` : null,
    },
  });
}

describe("mfaRecoveryCodes server functions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
    vi.stubEnv("SUPABASE_JWT_SECRET", "jwt-secret-for-tests-32-chars-min");
    vi.stubEnv("MFA_RECOVERY_CODE_PEPPER", PEPPER);

    mocks.callerRpc.mockResolvedValue({ data: "audit-1", error: null });
    mocks.companyRpc.mockResolvedValue({ data: "audit-2", error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: "user-default" }, error: null });
    mocks.deleteEqUser.mockResolvedValue({ error: null });
    mocks.insertCodes.mockResolvedValue({ error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.restoreEqId.mockResolvedValue({ error: null });
    mocks.listFactors.mockResolvedValue({ data: { factors: [{ id: "factor-1" }] }, error: null });
    mocks.deleteFactor.mockResolvedValue({ data: { id: "factor-1" }, error: null });

    mocks.createClient.mockReturnValue({
      auth: { getUser: mocks.getUser },
      rpc: mocks.companyRpc,
      from: (table: string) => {
        if (table === "profiles") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({ maybeSingle: mocks.profilesMaybeSingle }),
                }),
              }),
            }),
          };
        }
        return {
          delete: () => ({
            eq: (col1: string, val1: unknown) => {
              mocks.deleteEq(col1, val1);
              return {
                eq: (col2: string, val2: unknown) => {
                  mocks.deleteEq(col2, val2);
                  return mocks.deleteEqUser(col2, val2);
                },
              };
            },
          }),
          insert: mocks.insertCodes,
          update: (values: { used_at: string | null }) => {
            if (values.used_at === null) {
              return { eq: mocks.restoreEqId };
            }
            return {
              eq: (c1: string, v1: unknown) => {
                mocks.consumeEq(c1, v1);
                return {
                  eq: (c2: string, v2: unknown) => {
                    mocks.consumeEq(c2, v2);
                    return {
                      eq: (c3: string, v3: unknown) => {
                        mocks.consumeEq(c3, v3);
                        return {
                          is: () => ({
                            select: () => ({ maybeSingle: mocks.consumeMaybeSingle }),
                          }),
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    });
  });

  it("regenerates 10 codes, deletes old codes, requires aal2, and never passes codes to audit or console", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.regenerateFn.context = {
      userId,
      claims: { id: userId },
      supabase: { rpc: mocks.callerRpc },
    };

    await expect(
      runWithRequestCompany(COMPANY_A, () => regenerateMfaRecoveryCodes()),
    ).rejects.toThrow("AAL2_REQUIRED");

    stubBearerRequest(makeJwt({ sub: userId, aal: "aal2" }));
    const result = (await runWithRequestCompany(COMPANY_A, () => regenerateMfaRecoveryCodes())) as {
      codes: string[];
    };

    expect(result.codes).toHaveLength(10);
    expect(mocks.deleteEq).toHaveBeenCalledWith("company_id", COMPANY_A.id);
    expect(mocks.deleteEq).toHaveBeenCalledWith("user_id", userId);
    expect(mocks.deleteEqUser).toHaveBeenCalledWith("user_id", userId);
    expect(mocks.insertCodes).toHaveBeenCalledTimes(1);
    expect(mocks.deleteEqUser.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.insertCodes.mock.invocationCallOrder[0],
    );

    const auditCall = mocks.callerRpc.mock.calls[0];
    expect(auditCall[0]).toBe("write_audit");
    expect(auditCall[1]).toMatchObject({
      p_action: "mfa_recovery_codes.regenerated",
      p_entity_id: userId,
      p_after: { count: 10 },
      p_result: "success",
    });
    const auditJson = JSON.stringify(auditCall);
    for (const code of result.codes) {
      expect(auditJson).not.toContain(code);
    }
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleErrSpy).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    consoleErrSpy.mockRestore();
  });

  it("refuses support-session tokens with SUPPORT_SESSION_FORBIDDEN on both regenerate and redeem", async () => {
    const userId = "22222222-2222-4222-8222-222222222222";
    const supportToken = makeJwt({
      sub: userId,
      aal: "aal2",
      impersonator: "99999999-9999-4999-8999-999999999999",
    });
    stubBearerRequest(supportToken);
    mocks.regenerateFn.context = {
      userId,
      claims: { id: userId, impersonator: "99999999-9999-4999-8999-999999999999" },
      supabase: { rpc: mocks.callerRpc },
    };

    await expect(
      runWithRequestCompany(COMPANY_A, () => regenerateMfaRecoveryCodes()),
    ).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");
    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");
  });

  it("returns invalid and writes failed audit for a wrong code, then consumes once and deletes factors for a valid code", async () => {
    const userId = "33333333-3333-4333-8333-333333333333";
    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });

    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "WRONG-1234" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "invalid" });

    expect(mocks.companyRpc).toHaveBeenCalledWith(
      "write_audit",
      expect.objectContaining({
        p_action: "mfa_recovery_codes.failed",
        p_entity_id: userId,
        p_result: "failure",
      }),
    );

    // Correct code consumes once and deletes factors; second use is invalid.
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);
    mocks.consumeMaybeSingle
      .mockResolvedValueOnce({ data: { id: "row-1" }, error: null })
      .mockResolvedValueOnce({ data: null, error: null });

    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: validCode } })),
    ).resolves.toEqual({ ok: true });

    expect(mocks.consumeEq).toHaveBeenCalledWith("company_id", COMPANY_A.id);
    expect(mocks.consumeEq).toHaveBeenCalledWith("user_id", userId);
    expect(mocks.consumeEq).toHaveBeenCalledWith("code_hash", expectedHash);
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId, id: "factor-1" });
    expect(mocks.deleteEq).toHaveBeenCalledWith("company_id", COMPANY_A.id);
    expect(mocks.deleteEq).toHaveBeenCalledWith("user_id", userId);
    expect(mocks.deleteEqUser).toHaveBeenCalledWith("user_id", userId);
    expect(mocks.companyRpc).toHaveBeenCalledWith(
      "write_audit",
      expect.objectContaining({
        p_action: "mfa_recovery_codes.used",
        p_entity_id: userId,
        p_after: { count: 1 },
        p_result: "success",
      }),
    );
    expect(JSON.stringify(mocks.companyRpc.mock.calls)).not.toContain(validCode);
    expect(JSON.stringify(mocks.companyRpc.mock.calls)).not.toContain(expectedHash);

    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: validCode } })),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
  });

  it("restores used_at when deleting auth factors fails", async () => {
    const userId = "44444444-4444-4444-8444-444444444444";
    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "row-99" }, error: null });
    mocks.deleteFactor.mockResolvedValueOnce({ data: null, error: { message: "GoTrue down" } });

    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("GoTrue down");

    expect(mocks.restoreEqId).toHaveBeenCalledWith("id", "row-99");
  });

  it("returns invalid when profile is not in the host company (no cross-company use)", async () => {
    const userId = "55555555-5555-4555-8555-555555555555";
    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: null, error: null });

    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.consumeMaybeSingle).not.toHaveBeenCalled();
  });

  it("rate limits after 5 wrong tries for the same user", async () => {
    const userId = "66666666-6666-4666-8666-666666666666";
    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        runWithRequestCompany(COMPANY_A, () =>
          redeemMfaRecoveryCode({ data: { code: "WRONG-0000" } }),
        ),
      ).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "WRONG-0000" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "rate_limited" });

    expect(mocks.companyRpc).toHaveBeenLastCalledWith(
      "write_audit",
      expect.objectContaining({
        p_action: "mfa_recovery_codes.failed",
        p_entity_id: userId,
        p_after: { count: 1, reason: "rate_limited" },
        p_result: "failure",
        p_error_code: "RATE_LIMITED",
      }),
    );
  });

  it("rejects with Unauthorized before any database read when getUser fails", async () => {
    stubBearerRequest(makeJwt({ sub: "77777777-7777-4777-8777-777777777777", aal: "aal1" }));
    mocks.getUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: "Invalid JWT" },
    });

    await expect(
      runWithRequestCompany(COMPANY_A, () =>
        redeemMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("Unauthorized");

    expect(mocks.profilesMaybeSingle).not.toHaveBeenCalled();
    expect(mocks.consumeMaybeSingle).not.toHaveBeenCalled();
  });

  it("returns ok: true when post-delete cleanup or used audit fails and logs without code or hash", async () => {
    const userId = "88888888-8888-4888-8888-888888888888";
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });

    // Remaining-codes delete fails.
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "row-clean-1" }, error: null });
    mocks.deleteEqUser.mockResolvedValueOnce({ error: { message: "delete failed" } });
    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: validCode } })),
    ).resolves.toEqual({ ok: true });
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId, id: "factor-1" });

    // Writing `used` audit fails.
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "row-clean-2" }, error: null });
    mocks.companyRpc.mockResolvedValueOnce({ data: null, error: { message: "audit failed" } });
    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: validCode } })),
    ).resolves.toEqual({ ok: true });
    expect(mocks.deleteFactor).toHaveBeenCalledTimes(2);

    expect(consoleErrSpy).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(validCode);
    expect(logged).not.toContain(expectedHash);
    consoleErrSpy.mockRestore();
  });

  it("rethrows the original factor-delete error and logs when restoring used_at fails", async () => {
    const userId = "99999999-9999-4999-8999-999999999999";
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValueOnce({
      data: { id: "row-restore-fail" },
      error: null,
    });
    mocks.deleteFactor.mockResolvedValueOnce({ data: null, error: { message: "GoTrue down" } });
    mocks.restoreEqId.mockResolvedValueOnce({ error: { message: "restore failed" } });

    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: validCode } })),
    ).rejects.toThrow("GoTrue down");

    expect(mocks.restoreEqId).toHaveBeenCalledWith("id", "row-restore-fail");
    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(validCode);
    expect(logged).not.toContain(expectedHash);
    consoleErrSpy.mockRestore();
  });

  it("returns rate_limited and logs without code when rate-limited audit write fails", async () => {
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secretCode = "RATE-9999";
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
    mocks.profilesMaybeSingle.mockResolvedValue({ data: { id: userId }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        runWithRequestCompany(COMPANY_A, () =>
          redeemMfaRecoveryCode({ data: { code: secretCode } }),
        ),
      ).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    mocks.companyRpc.mockResolvedValueOnce({ data: null, error: { message: "audit down" } });
    await expect(
      runWithRequestCompany(COMPANY_A, () => redeemMfaRecoveryCode({ data: { code: secretCode } })),
    ).resolves.toEqual({ ok: false, reason: "rate_limited" });

    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(secretCode);
    consoleErrSpy.mockRestore();
  });
});
