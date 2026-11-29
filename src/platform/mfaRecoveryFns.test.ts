import { beforeEach, describe, expect, it, vi } from "vitest";

import { runWithHostContext, type HostResolution } from "@/company/requestCompany.server";
import { hashRecoveryCode, normaliseRecoveryCode } from "@/lib/mfaRecoveryCode.server";

const mocks = vi.hoisted(() => {
  const regenerateFn = Object.assign(() => regenerateFn.handler({ data: undefined }), {
    handler: null as unknown as (input: { data: unknown }) => Promise<unknown>,
  });
  const redeemFn = Object.assign(
    (input: { data: unknown }) => redeemFn.handler({ data: input.data }),
    {
      handler: null as unknown as (input: { data: unknown }) => Promise<unknown>,
    },
  );

  return {
    regenerateFn,
    redeemFn,
    createClient: vi.fn(),
    getRequest: vi.fn(),
    callerRpc: vi.fn(),
    getUser: vi.fn(),
    listFactors: vi.fn(),
    deleteFactor: vi.fn(),
    adminFrom: vi.fn(),
    auditInsert: vi.fn(),
    adminMaybeSingle: vi.fn(),
    deleteEqUser: vi.fn(),
    insertCodes: vi.fn(),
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
          handler: (handler: typeof mocks.regenerateFn.handler) => {
            mocks.regenerateFn.handler = handler;
            return mocks.regenerateFn;
          },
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
  };
});

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: mocks.getRequest,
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
    from: mocks.adminFrom,
  },
}));

import {
  redeemPlatformMfaRecoveryCode,
  regeneratePlatformMfaRecoveryCodes,
} from "./mfaRecoveryFns";

const PLATFORM_ADMIN_HOST: HostResolution = {
  kind: "platform_admin",
  host: "admin.ijary.test",
  company: null,
};

const COMPANY_HOST: HostResolution = {
  kind: "company",
  host: "alpha.ijary.test",
  company: {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    slug: "alpha",
    status: "active",
    host: "alpha.ijary.test",
  },
};

const PEPPER = "platform-test-pepper";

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

/** يعيد عاملاً TOTP مؤكَّداً كما يقرؤه GoTrue. */
function verifiedTotpFactor() {
  return { id: "factor-1", factor_type: "totp", status: "verified" };
}

describe("mfaRecoveryFns (platform)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
    vi.stubEnv("MFA_RECOVERY_CODE_PEPPER", PEPPER);

    mocks.callerRpc.mockResolvedValue({ data: true, error: null });
    mocks.auditInsert.mockResolvedValue({ error: null });
    mocks.adminMaybeSingle.mockResolvedValue({ data: { user_id: "admin" }, error: null });
    mocks.deleteEqUser.mockResolvedValue({ error: null });
    mocks.insertCodes.mockResolvedValue({ error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.restoreEqId.mockResolvedValue({ error: null });
    mocks.listFactors.mockResolvedValue({ data: { factors: [{ id: "factor-1" }] }, error: null });
    mocks.deleteFactor.mockResolvedValue({ data: { id: "factor-1" }, error: null });

    mocks.createClient.mockReturnValue({
      rpc: mocks.callerRpc,
      auth: { getUser: mocks.getUser },
    });

    mocks.adminFrom.mockImplementation((table: string) => {
      if (table === "platform_audit_log") {
        return { insert: mocks.auditInsert };
      }
      if (table === "platform_admins") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({ maybeSingle: mocks.adminMaybeSingle }),
            }),
          }),
        };
      }
      return {
        delete: () => ({ eq: mocks.deleteEqUser }),
        insert: mocks.insertCodes,
        update: (values: { used_at: string | null }) => {
          if (values.used_at === null) {
            return { eq: mocks.restoreEqId };
          }
          return {
            eq: () => ({
              eq: () => ({
                is: () => ({
                  select: () => ({ maybeSingle: mocks.consumeMaybeSingle }),
                }),
              }),
            }),
          };
        },
      };
    });
  });

  it("regenerates 10 codes for a platform admin and writes platform audit without codes", async () => {
    const adminId = "11111111-1111-4111-8111-111111111111";
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));

    const result = (await runWithHostContext(PLATFORM_ADMIN_HOST, () =>
      regeneratePlatformMfaRecoveryCodes(),
    )) as { codes: string[] };

    expect(result.codes).toHaveLength(10);
    expect(mocks.deleteEqUser).toHaveBeenCalledWith("user_id", adminId);
    expect(mocks.insertCodes).toHaveBeenCalledTimes(1);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "mfa_recovery_codes.regenerated",
        entity: "platform_mfa_recovery_codes",
        entity_id: adminId,
        actor_id: adminId,
        after: { count: 10 },
      }),
    );
    const auditJson = JSON.stringify(mocks.auditInsert.mock.calls);
    for (const code of result.codes) {
      expect(auditJson).not.toContain(code);
    }
  });

  it("refuses to mint recovery codes when a factor exists and the session proved nothing", async () => {
    // Recovery codes are a way back into the account: minting them without
    // proof of ownership lets a password-only session wipe the owner's factor
    // and enrol its own.
    const adminId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.listFactors.mockResolvedValue({
      data: { factors: [verifiedTotpFactor()] },
      error: null,
    });

    const result = await runWithHostContext(PLATFORM_ADMIN_HOST, () =>
      regeneratePlatformMfaRecoveryCodes(),
    );

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.deleteEqUser).not.toHaveBeenCalled();
    expect(mocks.insertCodes).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it.each([
    {
      scenario: "a factor exists and the session proved ownership",
      amr: [{ method: "totp", timestamp: Math.floor(Date.now() / 1000) - 20 }],
      factors: [verifiedTotpFactor()],
    },
    {
      scenario: "no factor is left to protect",
      amr: undefined,
      factors: [] as ReturnType<typeof verifiedTotpFactor>[],
    },
  ])("mints recovery codes when $scenario", async ({ amr, factors }) => {
    const adminId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2", amr }));
    mocks.listFactors.mockResolvedValue({ data: { factors }, error: null });

    const result = (await runWithHostContext(PLATFORM_ADMIN_HOST, () =>
      regeneratePlatformMfaRecoveryCodes(),
    )) as { codes: string[] };

    expect(result.codes).toHaveLength(10);
    expect(mocks.insertCodes).toHaveBeenCalledTimes(1);
  });

  it("returns invalid for a non-platform-admin or non-platform-admin host", async () => {
    const userId = "22222222-2222-4222-8222-222222222222";
    stubBearerRequest(makeJwt({ sub: userId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });

    await expect(
      runWithHostContext(COMPANY_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "invalid" });

    mocks.adminMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.consumeMaybeSingle).not.toHaveBeenCalled();
  });

  it("redeems a valid code once, deletes factors and remaining codes, and writes platform audit", async () => {
    const adminId = "33333333-3333-4333-8333-333333333333";
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);

    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "plat-row-1" }, error: null });

    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: validCode } }),
      ),
    ).resolves.toEqual({ ok: true });

    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId: adminId, id: "factor-1" });
    expect(mocks.deleteEqUser).toHaveBeenCalledWith("user_id", adminId);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "mfa_recovery_codes.used",
        entity: "platform_mfa_recovery_codes",
        entity_id: adminId,
        actor_id: adminId,
        after: { count: 1 },
      }),
    );
    const auditJson = JSON.stringify(mocks.auditInsert.mock.calls);
    expect(auditJson).not.toContain(validCode);
    expect(auditJson).not.toContain(expectedHash);
  });

  it("writes platform failed audit on wrong code and restores used_at if factor deletion fails", async () => {
    const adminId = "44444444-4444-4444-8444-444444444444";
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });

    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "WRONG-1234" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "mfa_recovery_codes.failed",
        entity: "platform_mfa_recovery_codes",
        entity_id: adminId,
      }),
    );

    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "plat-row-2" }, error: null });
    mocks.deleteFactor.mockResolvedValueOnce({ data: null, error: { message: "GoTrue down" } });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("GoTrue down");
    expect(mocks.restoreEqId).toHaveBeenCalledWith("id", "plat-row-2");
  });

  it("rejects with Unauthorized before any database read when getUser fails", async () => {
    stubBearerRequest(makeJwt({ sub: "55555555-5555-4555-8555-555555555555", aal: "aal1" }));
    mocks.getUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: "Invalid JWT" },
    });

    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("Unauthorized");

    expect(mocks.adminMaybeSingle).not.toHaveBeenCalled();
    expect(mocks.consumeMaybeSingle).not.toHaveBeenCalled();
  });

  it("refuses support-session tokens with SUPPORT_SESSION_FORBIDDEN on both regenerate and redeem", async () => {
    const adminId = "66666666-6666-4666-8666-666666666666";
    stubBearerRequest(
      makeJwt({
        sub: adminId,
        aal: "aal2",
        impersonator: "99999999-9999-4999-8999-999999999999",
      }),
    );

    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () => regeneratePlatformMfaRecoveryCodes()),
    ).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "ABCD-EF23" } }),
      ),
    ).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");
  });

  it("rate limits after 5 wrong tries for the same platform admin", async () => {
    const adminId = "77777777-7777-4777-8777-777777777777";
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        runWithHostContext(PLATFORM_ADMIN_HOST, () =>
          redeemPlatformMfaRecoveryCode({ data: { code: "WRONG-0000" } }),
        ),
      ).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: "WRONG-0000" } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "rate_limited" });

    expect(mocks.auditInsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "mfa_recovery_codes.failed",
        entity: "platform_mfa_recovery_codes",
        entity_id: adminId,
        actor_id: adminId,
        after: { count: 1, reason: "rate_limited" },
      }),
    );
  });

  it("returns ok: true when post-delete cleanup or used audit fails and logs without code or hash", async () => {
    const adminId = "88888888-8888-4888-8888-888888888888";
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });

    // Remaining-codes delete fails.
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "plat-clean-1" }, error: null });
    mocks.deleteEqUser.mockResolvedValueOnce({ error: { message: "delete failed" } });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: validCode } }),
      ),
    ).resolves.toEqual({ ok: true });
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId: adminId, id: "factor-1" });

    // Writing `used` audit fails.
    mocks.consumeMaybeSingle.mockResolvedValueOnce({ data: { id: "plat-clean-2" }, error: null });
    mocks.auditInsert.mockResolvedValueOnce({ error: { message: "audit failed" } });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: validCode } }),
      ),
    ).resolves.toEqual({ ok: true });
    expect(mocks.deleteFactor).toHaveBeenCalledTimes(2);

    expect(consoleErrSpy).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(validCode);
    expect(logged).not.toContain(expectedHash);
    consoleErrSpy.mockRestore();
  });

  it("rethrows the original factor-delete error and logs when restoring platform used_at fails", async () => {
    const adminId = "99999999-9999-4999-8999-999999999999";
    const validCode = "ABCD-EF23";
    const expectedHash = hashRecoveryCode(normaliseRecoveryCode(validCode), PEPPER);
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValueOnce({
      data: { id: "plat-restore-fail" },
      error: null,
    });
    mocks.deleteFactor.mockResolvedValueOnce({ data: null, error: { message: "GoTrue down" } });
    mocks.restoreEqId.mockResolvedValueOnce({ error: { message: "restore failed" } });

    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: validCode } }),
      ),
    ).rejects.toThrow("GoTrue down");

    expect(mocks.restoreEqId).toHaveBeenCalledWith("id", "plat-restore-fail");
    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(validCode);
    expect(logged).not.toContain(expectedHash);
    consoleErrSpy.mockRestore();
  });

  it("returns rate_limited and logs without code when platform rate-limited audit write fails", async () => {
    const adminId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secretCode = "RATE-8888";
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal1" }));
    mocks.getUser.mockResolvedValue({ data: { user: { id: adminId } }, error: null });
    mocks.consumeMaybeSingle.mockResolvedValue({ data: null, error: null });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        runWithHostContext(PLATFORM_ADMIN_HOST, () =>
          redeemPlatformMfaRecoveryCode({ data: { code: secretCode } }),
        ),
      ).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    mocks.auditInsert.mockResolvedValueOnce({ error: { message: "audit down" } });
    await expect(
      runWithHostContext(PLATFORM_ADMIN_HOST, () =>
        redeemPlatformMfaRecoveryCode({ data: { code: secretCode } }),
      ),
    ).resolves.toEqual({ ok: false, reason: "rate_limited" });

    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrSpy.mock.calls);
    expect(logged).not.toContain(secretCode);
    consoleErrSpy.mockRestore();
  });
});
