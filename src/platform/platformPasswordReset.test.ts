import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESET_RESPONSE_FLOOR_MS } from "@/auth/passwordResetCode.server";
import { runWithHostContext, type HostResolution } from "@/company/requestCompany.server";
import { resetPlatformState, state } from "@/platform/platformPasswordReset.testkit";

const ADMIN_ID = "44444444-4444-4444-8444-444444444444";
const ADMIN_EMAIL = "owner@ijary.app";

const mocks = vi.hoisted(() => ({
  getUserById: vi.fn(),
  updateUserById: vi.fn(),
  deleteFactor: vi.fn(),
  listFactors: vi.fn(),
  writePlatformAudit: vi.fn(),
  signOutAuthUser: vi.fn(),
  deliverPlatformEmail: vi.fn(),
  setResponseStatus: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", async () => {
  const kit = await import("@/platform/platformPasswordReset.testkit");
  return {
    supabaseAdmin: {
      from: kit.platformFrom,
      rpc: kit.platformRpc,
      auth: {
        admin: {
          getUserById: mocks.getUserById,
          updateUserById: mocks.updateUserById,
          mfa: { deleteFactor: mocks.deleteFactor, listFactors: mocks.listFactors },
        },
      },
    },
  };
});
vi.mock("@/platform/audit", () => ({ writePlatformAudit: mocks.writePlatformAudit }));
vi.mock("@/platform/authAdmin.server", () => ({ signOutAuthUser: mocks.signOutAuthUser }));
vi.mock("@/platform/platformEmail", () => ({ deliverPlatformEmail: mocks.deliverPlatformEmail }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    handler: () => () => Promise.reject(new Error("not under test")),
    inputValidator: () => ({
      handler:
        (handler: (input: { data: unknown }) => Promise<unknown>) => (input: { data: unknown }) =>
          handler({ data: input.data }),
    }),
  }),
}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => new Request("https://admin.ijary.test/", { headers: {} }),
  setResponseStatus: mocks.setResponseStatus,
}));

const { confirmPlatformResetCode, sendPlatformResetCode, startPlatformResetCode } =
  await import("@/platform/platformPasswordReset");
const { startPlatformPasswordReset, sendPlatformPasswordReset, confirmPlatformPasswordReset } =
  await import("@/platform/platformPasswordResetFns");

const ADMIN_HOST: HostResolution = {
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

let slept: number[];
const context = () => ({
  clientIp: "203.0.113.9",
  clock: { now: () => 0, sleep: async (ms: number) => void slept.push(ms) },
});

/**
 * يبدأ طلباً لبريد المشرف ويرسل الرمز، ويعيد معرّف الطلب والرمز المُرسل.
 */
async function issueAdminCode(): Promise<{ requestId: string; code: string }> {
  const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
  if (!started.ok) throw new Error("start failed");
  await sendPlatformResetCode(context(), { requestId: started.requestId });
  const text = mocks.deliverPlatformEmail.mock.calls.at(-1)?.[0].text as string;
  const code = /\d{6}/.exec(text)?.[0] ?? "";
  return { requestId: started.requestId, code };
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetPlatformState(ADMIN_ID);
  slept = [];
  mocks.getUserById.mockResolvedValue({ data: { user: { id: ADMIN_ID, email: ADMIN_EMAIL } } });
  mocks.updateUserById.mockResolvedValue({ error: null });
  // Logged with the RPCs, so a test can check what ran before what.
  mocks.signOutAuthUser.mockImplementation(async () => {
    state.rpcCalls.push({ name: "signOutAuthUser", args: {} });
    return { error: null };
  });
  mocks.writePlatformAudit.mockImplementation(async (entry: { action: string }) => {
    state.rpcCalls.push({ name: `audit:${entry.action}`, args: {} });
  });
  mocks.deliverPlatformEmail.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("platform reset steps", () => {
  it("answers a known and an unknown email in the same shape, masked as typed", async () => {
    const real = await startPlatformResetCode(context(), { email: "Owner@ijary.app" });
    const ghost = await startPlatformResetCode(context(), { email: "ghost@ijary.app" });

    expect(real).toEqual({
      ok: true,
      requestId: expect.any(String),
      channels: [{ channel: "email", masked: "o***@ijary.app" }],
    });
    expect(ghost).toEqual({
      ok: true,
      requestId: expect.any(String),
      channels: [{ channel: "email", masked: "g***@ijary.app" }],
    });
    expect(state.rows.map((r) => r.user_id)).toEqual([ADMIN_ID, null]);
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS, RESET_RESPONSE_FLOOR_MS]);
  });

  it("reads every active admin's address, even after the first one matches", async () => {
    const OTHER_ID = "66666666-6666-4666-8666-666666666666";
    state.admins = [
      { user_id: ADMIN_ID, is_active: true },
      { user_id: OTHER_ID, is_active: true },
    ];

    await startPlatformResetCode(context(), { email: ADMIN_EMAIL });

    expect(mocks.getUserById.mock.calls.map(([id]) => id)).toEqual([ADMIN_ID, OTHER_ID]);
    expect(state.rows[0].user_id).toBe(ADMIN_ID);
  });

  it("never matches an inactive super admin", async () => {
    state.admins = [{ user_id: ADMIN_ID, is_active: false }];

    await startPlatformResetCode(context(), { email: ADMIN_EMAIL });

    expect(state.rows[0].user_id).toBeNull();
  });

  it("sends the code with the platform sender and acknowledges a decoy the same way", async () => {
    await issueAdminCode();
    const ghost = await startPlatformResetCode(context(), { email: "ghost@ijary.app" });
    if (!ghost.ok) throw new Error("start failed");

    const decoy = await sendPlatformResetCode(context(), { requestId: ghost.requestId });

    expect(decoy).toEqual({ ok: true });
    expect(mocks.deliverPlatformEmail).toHaveBeenCalledTimes(1);
    expect(mocks.deliverPlatformEmail.mock.calls[0][0].to).toBe(ADMIN_EMAIL);
  });

  it("delivers once when two sends race for the same request", async () => {
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");
    const send = () => sendPlatformResetCode(context(), { requestId: started.requestId });

    const results = await Promise.all([send(), send()]);

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(mocks.deliverPlatformEmail).toHaveBeenCalledOnce();
    expect(state.rows[0].sends).toBe(1);
  });

  it("delivers nothing while the admin's password write is in flight; a resend after it does", async () => {
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");
    state.writeInFlight.add(ADMIN_ID);

    const during = await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(during).toEqual({ ok: true });
    expect(mocks.deliverPlatformEmail).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ user_id: ADMIN_ID, sends: 0, code_hash: null });
    expect(mocks.writePlatformAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        after: { channel: "email", ok: false, error_code: "PASSWORD_WRITE_IN_FLIGHT" },
      }),
    );

    state.writeInFlight.clear();
    await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(mocks.deliverPlatformEmail).toHaveBeenCalledOnce();
    expect(state.rows[0].sends).toBe(1);
  });

  it("delivers nothing to an admin removed from the roster after the start", async () => {
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");
    state.admins = [{ user_id: ADMIN_ID, is_active: false }];

    const result = await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(result).toEqual({ ok: true });
    expect(mocks.deliverPlatformEmail).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ sends: 1, code_hash: null });
    expect(mocks.writePlatformAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        after: { channel: "email", ok: false, error_code: "ACCOUNT_UNAVAILABLE" },
      }),
    );
  });

  it("answers a consumed request like a decoy and delivers nothing", async () => {
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");
    state.rows[0].consumed_at = new Date().toISOString();

    const result = await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(result).toEqual({ ok: true });
    expect(mocks.deliverPlatformEmail).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ sends: 0, code_hash: null });
  });

  it("hides a delivery failure and audits it without the code", async () => {
    mocks.deliverPlatformEmail.mockResolvedValue({
      ok: false,
      error: "EMAIL_TEST_PROVIDER_ERROR",
    });
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");

    const result = await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(result).toEqual({ ok: true });
    expect(mocks.writePlatformAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform.password_reset.request",
        after: { channel: "email", ok: false, error_code: "DELIVERY_FAILED" },
      }),
    );
  });

  it.each([ADMIN_EMAIL, "ghost@ijary.app"])(
    "keys the visible send limit on the identifier hash for a real and an unknown email (%s)",
    async (email) => {
      const started = await startPlatformResetCode(context(), { email });
      if (!started.ok) throw new Error("start failed");
      state.spentSlots.add(`send:${state.rows[0].identifier_hash}`);

      const result = await sendPlatformResetCode(context(), { requestId: started.requestId });

      expect(result).toEqual({ ok: false, error: "RESET_RATE_LIMITED" });
      expect(mocks.deliverPlatformEmail).not.toHaveBeenCalled();
    },
  );

  it("hides the per-admin cap behind the usual acknowledgement and delivers nothing", async () => {
    state.spentSlots.add(`user_send:${ADMIN_ID}`);
    const started = await startPlatformResetCode(context(), { email: ADMIN_EMAIL });
    if (!started.ok) throw new Error("start failed");

    const result = await sendPlatformResetCode(context(), { requestId: started.requestId });

    expect(result).toEqual({ ok: true });
    expect(mocks.deliverPlatformEmail).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ sends: 1, code_hash: null });
    expect(mocks.writePlatformAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        after: { channel: "email", ok: false, error_code: "ACCOUNT_RATE_LIMITED" },
      }),
    );
  });

  it("changes only the password: MFA factors are never touched", async () => {
    const { requestId, code } = await issueAdminCode();

    const result = await confirmPlatformResetCode(context(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.updateUserById).toHaveBeenCalledWith(ADMIN_ID, { password: "N3w-passw0rd" });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
    expect(mocks.signOutAuthUser).toHaveBeenCalledWith(ADMIN_ID);
    expect(JSON.stringify(mocks.writePlatformAudit.mock.calls)).not.toContain(code);
  });

  it("frees the reservation and closes the admin's other open codes after the change", async () => {
    const { requestId, code } = await issueAdminCode();

    await confirmPlatformResetCode(context(), { requestId, code, newPassword: "N3w-passw0rd" });

    const names = state.rpcCalls.map((call) => call.name);
    expect(state.rpcCalls).toContainEqual({
      name: "finalize_platform_password_reset",
      args: { p_user_id: ADMIN_ID, p_attempt_id: expect.any(String) },
    });
    expect(names.indexOf("finalize_platform_password_reset")).toBeLessThan(
      names.indexOf("signOutAuthUser"),
    );
    expect(state.inflight.size).toBe(0);
  });

  it("reports success with cleanup_failed when the session revoke fails", async () => {
    mocks.signOutAuthUser.mockRejectedValue(new Error("GoTrue down"));
    const { requestId, code } = await issueAdminCode();

    const result = await confirmPlatformResetCode(context(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.writePlatformAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform.password_reset.success",
        after: { cleanup_failed: true },
      }),
    );
    // Revocation is not skipped by the failed sweep: it already ran.
    expect(state.rpcCalls.map((call) => call.name)).toContain("finalize_platform_password_reset");
  });

  it("refuses a wrong code with the generic invalid-code error", async () => {
    const { requestId } = await issueAdminCode();

    await expect(
      confirmPlatformResetCode(context(), { requestId, code: "000000", newPassword: "N3w-pass" }),
    ).resolves.toEqual({ ok: false, error: "RESET_CODE_INVALID" });
  });

  it("maps a held admin to the try-again-later error", async () => {
    const { requestId, code } = await issueAdminCode();
    state.held.add(ADMIN_ID);

    await expect(
      confirmPlatformResetCode(context(), { requestId, code, newPassword: "N3w-passw0rd" }),
    ).resolves.toEqual({ ok: false, error: "RESET_HELD" });
    await expect(
      confirmPlatformResetCode(context(), { requestId, code: "000000", newPassword: "N3w-pass" }),
    ).resolves.toEqual({ ok: false, error: "RESET_CODE_INVALID" });
  });

  it("gives the code back on a definitive rejection", async () => {
    mocks.updateUserById.mockResolvedValue({ error: { message: "weak", status: 422 } });
    const { requestId, code } = await issueAdminCode();

    const result = await confirmPlatformResetCode(context(), {
      requestId,
      code,
      newPassword: "password",
    });

    expect(result).toEqual({ ok: false, error: "RESET_PASSWORD_REJECTED" });
    expect(state.rows[0].consumed_at).toBeNull();
    expect(state.rpcCalls).toContainEqual({
      name: "release_platform_password_reset_inflight",
      args: { p_user_id: ADMIN_ID, p_attempt_id: expect.any(String) },
    });
    expect(state.inflight.size).toBe(0);
  });

  it("holds the admin and audits an ambiguous outcome", async () => {
    mocks.updateUserById.mockRejectedValue(new Error("fetch failed"));
    const { requestId, code } = await issueAdminCode();

    const result = await confirmPlatformResetCode(context(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_FAILED" });
    const names = state.rpcCalls.map((call) => call.name);
    expect(names).toContain("record_platform_password_reset_ambiguous");
    expect(names.indexOf("record_platform_password_reset_ambiguous")).toBeLessThan(
      names.indexOf("audit:platform.password_reset.ambiguous"),
    );
    expect(state.held.has(ADMIN_ID)).toBe(true);
    // The password may have changed: the sessions are swept anyway.
    expect(mocks.signOutAuthUser).toHaveBeenCalledWith(ADMIN_ID);
  });

  it("returns RESET_FAILED, reopens the code, and writes no ambiguous audit when the permit rejects with 42501", async () => {
    const { requestId, code } = await issueAdminCode();
    state.beforePermit = () => ({ code: "42501", message: "permission denied" });

    const result = await confirmPlatformResetCode(context(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_FAILED" });
    expect(state.rows[0].consumed_at).toBeNull();
    expect(state.inflight.size).toBe(0);
    expect(state.held.has(ADMIN_ID)).toBe(false);
    expect(mocks.updateUserById).not.toHaveBeenCalled();
    expect(mocks.signOutAuthUser).not.toHaveBeenCalled();
    expect(mocks.writePlatformAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "platform.password_reset.ambiguous" }),
    );
  });

  it("keeps the earlier code verifiable when a resend is skipped past the per-admin cap", async () => {
    const { requestId, code } = await issueAdminCode();
    const before = { ...state.rows[0] };
    state.spentSlots.add(`user_send:${ADMIN_ID}`);

    await sendPlatformResetCode(context(), { requestId });

    expect(state.rows[0]).toMatchObject({
      code_hash: before.code_hash,
      expires_at: before.expires_at,
      sends: before.sends + 1,
    });
    await expect(
      confirmPlatformResetCode(context(), { requestId, code, newPassword: "N3w-passw0rd" }),
    ).resolves.toEqual({ ok: true });
  });

  it("answers a decoy whose claim fails with the usual acknowledgement after the floor", async () => {
    const ghost = await startPlatformResetCode(context(), { email: "ghost@ijary.app" });
    if (!ghost.ok) throw new Error("start failed");
    state.failUpdates = true;
    slept = [];

    const result = await sendPlatformResetCode(context(), { requestId: ghost.requestId });

    expect(result).toEqual({ ok: true });
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/^\[password-reset\] .+ failed: DELIVERY_TASK_FAILED$/),
    );
  });
});

describe("platform reset server functions", () => {
  it("refuses every step off the super admin host without touching the tables", async () => {
    const requestId = "55555555-5555-4555-8555-555555555555";

    await runWithHostContext(COMPANY_HOST, async () => {
      await expect(startPlatformPasswordReset({ data: { email: ADMIN_EMAIL } })).resolves.toEqual({
        ok: false,
        error: "RESET_REQUEST_INVALID",
      });
      await expect(sendPlatformPasswordReset({ data: { requestId } })).resolves.toEqual({
        ok: false,
        error: "RESET_REQUEST_INVALID",
      });
      await expect(
        confirmPlatformPasswordReset({
          data: { requestId, code: "123456", newPassword: "N3w-passw0rd" },
        }),
      ).resolves.toEqual({ ok: false, error: "RESET_CODE_INVALID" });
    });

    expect(state.rows).toEqual([]);
    expect(state.rpcCalls).toEqual([]);
  });

  it("answers HTTP 429 on the super admin host once rate-limited", async () => {
    state.limited = true;

    const result = await runWithHostContext(ADMIN_HOST, () =>
      startPlatformPasswordReset({ data: { email: ADMIN_EMAIL } }),
    );

    expect(result).toEqual({ ok: false, error: "RESET_RATE_LIMITED" });
    expect(mocks.setResponseStatus).toHaveBeenCalledWith(429);
  });
});
