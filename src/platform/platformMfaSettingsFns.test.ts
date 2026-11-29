import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRequest: vi.fn(),
  requirePlatformAdmin: vi.fn(),
  listFactors: vi.fn(),
  deleteFactor: vi.fn(),
  adminSelectEqMaybeSingle: vi.fn(),
  adminUpdateEq: vi.fn(),
  recoveryDeleteEq: vi.fn(),
  auditInsert: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    handler: (fn: () => Promise<unknown>) => async () => fn(),
    inputValidator: (validate: (data: unknown) => unknown) => ({
      handler:
        (fn: (input: { data: unknown }) => Promise<unknown>) =>
        async (options: { data: unknown }) =>
          fn({ data: validate(options?.data) }),
    }),
  }),
}));

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: mocks.getRequest,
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
    from: (table: string) => {
      if (table === "platform_admins") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: mocks.adminSelectEqMaybeSingle,
            }),
          }),
          update: (values: { mfa_enabled: boolean }) => ({
            eq: (col: string, val: string) => mocks.adminUpdateEq(values, col, val),
          }),
        };
      }
      if (table === "platform_mfa_recovery_codes") {
        return {
          delete: () => ({
            eq: (col: string, val: string) => mocks.recoveryDeleteEq(col, val),
          }),
        };
      }
      if (table === "platform_audit_log") {
        return {
          insert: mocks.auditInsert,
        };
      }
      return {};
    },
  },
}));

vi.mock("@/platform/requirePlatformAdmin.server", () => ({
  PLATFORM_ADMIN_REQUIRED: "PLATFORM_ADMIN_REQUIRED",
  requirePlatformAdmin: mocks.requirePlatformAdmin,
}));

import {
  disablePlatformMfa,
  enablePlatformMfa,
  getPlatformMfaStatus,
} from "./platformMfaSettingsFns";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";

/** يبني رمز JWT اختبارياً بالحمولة المعطاة. */
function makeJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `header.${encoded}.signature`;
}

/** يضبط ترويسة التفويض في الطلب الوهمي. */
function stubBearerRequest(token: string | null) {
  mocks.getRequest.mockReturnValue({
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "authorization" && token ? `Bearer ${token}` : null,
    },
  });
}

describe("platformMfaSettingsFns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: ADMIN_ID });
    mocks.adminSelectEqMaybeSingle.mockResolvedValue({
      data: { mfa_enabled: true },
      error: null,
    });
    mocks.adminUpdateEq.mockResolvedValue({ error: null });
    mocks.recoveryDeleteEq.mockResolvedValue({ error: null });
    mocks.auditInsert.mockResolvedValue({ error: null });
    mocks.listFactors.mockResolvedValue({
      data: {
        factors: [{ id: "factor-1", factor_type: "totp", status: "verified" }],
      },
      error: null,
    });
    mocks.deleteFactor.mockResolvedValue({ error: null });
  });

  it("refuses support-session bearers with SUPPORT_SESSION_FORBIDDEN", async () => {
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        impersonator: "99999999-9999-4999-8999-999999999999",
      }),
    );

    await expect(getPlatformMfaStatus()).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");
    await expect(disablePlatformMfa({ data: { keepFactor: true } })).rejects.toThrow(
      "SUPPORT_SESSION_FORBIDDEN",
    );
    await expect(enablePlatformMfa({ data: { mode: "new" } })).rejects.toThrow(
      "SUPPORT_SESSION_FORBIDDEN",
    );
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
  });

  it("returns status enabled and hasVerifiedFactor from database and GoTrue", async () => {
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal2" }));
    mocks.adminSelectEqMaybeSingle.mockResolvedValueOnce({
      data: { mfa_enabled: false },
      error: null,
    });

    const status = await getPlatformMfaStatus();
    expect(status).toEqual({ enabled: false, hasVerifiedFactor: true });
  });

  it("returns reverify_required and leaves flag unchanged when disable lacks recent amr totp", async () => {
    const staleTimestamp = Math.floor(Date.now() / 1000) - 600;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: staleTimestamp }],
      }),
    );

    const result = await disablePlatformMfa({ data: { keepFactor: true } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it("returns reverify_required when the bearer carries no amr claim at all", async () => {
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal1" }));

    const result = await disablePlatformMfa({ data: { keepFactor: true } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it("returns reverify_required when the amr claim carries only a password", async () => {
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) }],
      }),
    );

    const result = await disablePlatformMfa({ data: { keepFactor: true } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it("returns reverify_required when the amr timestamp lies in the future", async () => {
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: Math.floor(Date.now() / 1000) + 600 }],
      }),
    );

    const result = await disablePlatformMfa({ data: { keepFactor: true } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
  });

  it("disables with keepFactor: true without deleting factors and writes audit", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 30;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    const result = await disablePlatformMfa({ data: { keepFactor: true } });

    expect(result).toEqual({ ok: true });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.recoveryDeleteEq).not.toHaveBeenCalled();
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: false }, "user_id", ADMIN_ID);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.mfa_disabled",
        entity: "platform_admin",
        entity_id: ADMIN_ID,
        actor_id: ADMIN_ID,
        after: { keepFactor: true },
      }),
    );
  });

  it("disables with keepFactor: false by deleting factors and recovery codes", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 10;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    const result = await disablePlatformMfa({ data: { keepFactor: false } });

    expect(result).toEqual({ ok: true });
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId: ADMIN_ID, id: "factor-1" });
    expect(mocks.recoveryDeleteEq).toHaveBeenCalledWith("user_id", ADMIN_ID);
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: false }, "user_id", ADMIN_ID);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.mfa_disabled",
        after: { keepFactor: false },
      }),
    );
  });

  it("keeps the disable audit row free of codes and secrets", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 10;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    await disablePlatformMfa({ data: { keepFactor: false } });

    const auditPayload = JSON.stringify(mocks.auditInsert.mock.calls[0]?.[0]);
    expect(auditPayload).not.toMatch(/totp|secret|code/i);
  });

  it("writes the audit row and the flag before it deletes the factors", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 10;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    await disablePlatformMfa({ data: { keepFactor: false } });

    // The deletion cannot be undone, so the trace and the flag must exist
    // before it happens.
    expect(mocks.auditInsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteFactor.mock.invocationCallOrder[0],
    );
    expect(mocks.adminUpdateEq.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteFactor.mock.invocationCallOrder[0],
    );
  });

  it("disables without a code when there is no verified factor left to prove", async () => {
    mocks.listFactors.mockResolvedValue({ data: { factors: [] }, error: null });
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal1" }));

    const result = await disablePlatformMfa({ data: { keepFactor: false } });

    expect(result).toEqual({ ok: true });
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: false }, "user_id", ADMIN_ID);
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
  });

  it("returns no_kept_factor when enable restore is called without a verified factor", async () => {
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal1" }));
    mocks.listFactors.mockResolvedValueOnce({ data: { factors: [] }, error: null });

    const result = await enablePlatformMfa({ data: { mode: "restore" } });

    expect(result).toEqual({ ok: false, reason: "no_kept_factor" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
  });

  it("returns reverify_required when enable restore has a stale amr", async () => {
    const staleTimestamp = Math.floor(Date.now() / 1000) - 301;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: staleTimestamp }],
      }),
    );

    const result = await enablePlatformMfa({ data: { mode: "restore" } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
  });

  it("enables restore when verified factor and recent amr are present", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 20;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    const result = await enablePlatformMfa({ data: { mode: "restore" } });

    expect(result).toEqual({ ok: true, enrolRequired: false });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: true }, "user_id", ADMIN_ID);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.mfa_enabled",
        after: { mode: "restore" },
      }),
    );
  });

  it("enables new by deleting factors and recovery codes, setting flag true, and returning enrolRequired", async () => {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 5;
    stubBearerRequest(
      makeJwt({
        sub: ADMIN_ID,
        aal: "aal2",
        amr: [{ method: "totp", timestamp: recentTimestamp }],
      }),
    );

    const result = await enablePlatformMfa({ data: { mode: "new" } });

    expect(result).toEqual({ ok: true, enrolRequired: true });
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ userId: ADMIN_ID, id: "factor-1" });
    expect(mocks.recoveryDeleteEq).toHaveBeenCalledWith("user_id", ADMIN_ID);
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: true }, "user_id", ADMIN_ID);

    const auditPayload = JSON.stringify(mocks.auditInsert.mock.calls[0]?.[0]);
    expect(auditPayload).not.toMatch(/totp|secret|code/i);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.mfa_enabled",
        after: { mode: "new" },
      }),
    );
    // The trace and the flag exist before the old factor is wiped.
    expect(mocks.auditInsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteFactor.mock.invocationCallOrder[0],
    );
    expect(mocks.adminUpdateEq.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteFactor.mock.invocationCallOrder[0],
    );
  });

  it("returns reverify_required when enable new would wipe a factor the session never proved", async () => {
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal1" }));

    const result = await enablePlatformMfa({ data: { mode: "new" } });

    expect(result).toEqual({ ok: false, reason: "reverify_required" });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.recoveryDeleteEq).not.toHaveBeenCalled();
    expect(mocks.adminUpdateEq).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it("enables new without a code when no verified factor is left to wipe", async () => {
    mocks.listFactors.mockResolvedValue({ data: { factors: [] }, error: null });
    stubBearerRequest(makeJwt({ sub: ADMIN_ID, aal: "aal1" }));

    const result = await enablePlatformMfa({ data: { mode: "new" } });

    expect(result).toEqual({ ok: true, enrolRequired: true });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.recoveryDeleteEq).toHaveBeenCalledWith("user_id", ADMIN_ID);
    expect(mocks.adminUpdateEq).toHaveBeenCalledWith({ mfa_enabled: true }, "user_id", ADMIN_ID);
  });
});
