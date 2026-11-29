import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT,
  BOTH_CHANNELS,
  codeState,
  COMPANY,
  fakeCompanyClient,
  frozenClock,
  OTHER_COMPANY,
  resetCodeState,
  USER_ID,
} from "@/fns/passwordResetCode.testkit";

const mocks = vi.hoisted(() => ({
  loadCompanyResetChannels: vi.fn(),
  loadCompanyResetChannel: vi.fn(),
  loadResetAccount: vi.fn(),
  loadResetAccountById: vi.fn(),
  sendResetCodeEmail: vi.fn(),
  sendResetCodeWhatsApp: vi.fn(),
  prepareResetCodeWhatsApp: vi.fn(),
  updateAuthUserById: vi.fn(),
  cleanUpAfterReset: vi.fn(),
  auditAmbiguousReset: vi.fn(),
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: (companyId: string) => fakeCompanyClient(companyId),
}));
vi.mock("@/fns/passwordResetDestinations.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fns/passwordResetDestinations.server")>()),
  loadCompanyResetChannels: mocks.loadCompanyResetChannels,
  loadCompanyResetChannel: mocks.loadCompanyResetChannel,
  loadResetAccount: mocks.loadResetAccount,
  loadResetAccountById: mocks.loadResetAccountById,
}));
vi.mock("@/fns/passwordResetSenders.server", () => ({
  redactResetCode: (message: string, code: string) => message.split(code).join("[code]"),
  reserveResetWhatsAppQuota: async (db: { rpc: (name: string) => Promise<{ data: unknown }> }) =>
    (await db.rpc("reserve_reset_whatsapp_quota")).data ?? null,
  refundResetWhatsAppQuota: async (
    db: { rpc: (name: string, args: object) => Promise<unknown> },
    month: string,
  ) => {
    await db.rpc("refund_whatsapp_quota", { p_month: month });
  },
  sendResetCodeEmail: mocks.sendResetCodeEmail,
  prepareResetCodeWhatsApp: (route: unknown, delivery: unknown) => {
    mocks.prepareResetCodeWhatsApp(route, delivery);
    return () => mocks.sendResetCodeWhatsApp(route, delivery);
  },
}));
vi.mock("@/fns/passwordResetAccount.server", () => ({
  cleanUpAfterReset: mocks.cleanUpAfterReset,
  auditAmbiguousReset: mocks.auditAmbiguousReset,
}));
vi.mock("@/platform/authAdmin.server", () => ({
  updateAuthUserById: mocks.updateAuthUserById,
  signOutAuthUser: async () => ({ data: null, error: null }),
}));
vi.mock("@/fns/publicBranding.server", () => ({
  readPublicBranding: async () => ({ nameAr: "دانات", nameEn: "Danat" }),
}));

const { confirmResetCode, sendResetCode, startResetCode } =
  await import("@/fns/passwordResetCode.server");

let slept: number[];
let logged: string[];

/**
 * يبني سياق طلب على مضيف الشركة المعطاة.
 */
function contextFor(company = COMPANY) {
  return { company, clientIp: "203.0.113.9", clock: frozenClock((ms) => slept.push(ms)) };
}

/**
 * يبدأ طلباً لحساب حقيقي ويرسل الرمز بالبريد، ويعيد معرّف الطلب والرمز المُرسل.
 */
async function issueRealCode(): Promise<{ requestId: string; code: string }> {
  const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
  if (!started.ok) throw new Error("start failed");
  await sendResetCode(contextFor(), { requestId: started.requestId, channel: "email" });
  const code = mocks.sendResetCodeEmail.mock.calls.at(-1)?.[1].code as string;
  return { requestId: started.requestId, code };
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  resetCodeState();
  vi.clearAllMocks();
  slept = [];
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
  mocks.loadCompanyResetChannels.mockResolvedValue(BOTH_CHANNELS);
  mocks.loadCompanyResetChannel.mockImplementation(async (_db, _companyId, channel: string) =>
    channel === "email"
      ? { email: true, whatsapp: null }
      : { email: false, whatsapp: BOTH_CHANNELS.whatsapp },
  );
  mocks.loadResetAccount.mockImplementation(async (_db, identifier: string) =>
    identifier === "owner" ? ACCOUNT : null,
  );
  mocks.loadResetAccountById.mockResolvedValue(ACCOUNT);
  mocks.sendResetCodeEmail.mockResolvedValue(undefined);
  mocks.sendResetCodeWhatsApp.mockResolvedValue(undefined);
  mocks.updateAuthUserById.mockResolvedValue({ error: null });
  mocks.cleanUpAfterReset.mockResolvedValue({ cleanupFailed: false, tenantId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("confirmResetCode", () => {
  it("sets the new password, frees the reservation, then cleans the account up", async () => {
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true, portalAccount: false });
    expect(mocks.updateAuthUserById).toHaveBeenCalledWith(USER_ID, { password: "N3w-passw0rd" });
    expect(codeState.finalized).toEqual([{ userId: USER_ID, attemptId: expect.any(String) }]);
    expect(codeState.inflight.size).toBe(0);
    expect(mocks.cleanUpAfterReset).toHaveBeenCalledWith(expect.anything(), USER_ID);
    expect(codeState.audits.at(-1)).toMatchObject({
      p_action: "auth.password_reset.success",
      p_after: { via: "email", client_ip: "203.0.113.9" },
    });
  });

  it("refuses a wrong code with the generic invalid-code error", async () => {
    const { requestId } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code: "000000",
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_CODE_INVALID" });
    expect(mocks.updateAuthUserById).not.toHaveBeenCalled();
  });

  it("refuses a decoy request the same way as a wrong code", async () => {
    const ghost = await startResetCode(contextFor(), { identifier: "ghost", audience: "staff" });
    if (!ghost.ok) throw new Error("start failed");

    const result = await confirmResetCode(contextFor(), {
      requestId: ghost.requestId,
      code: "123456",
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_CODE_INVALID" });
  });

  it("refuses a request from another company even with the right code", async () => {
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(OTHER_COMPANY), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_CODE_INVALID" });
    expect(mocks.updateAuthUserById).not.toHaveBeenCalled();
  });

  it("audits the lockout once, on the attempt that locks the request", async () => {
    const { requestId } = await issueRealCode();

    for (let i = 0; i < 6; i += 1) {
      await confirmResetCode(contextFor(), { requestId, code: "000000", newPassword: "N3w-pass" });
    }

    // The lockout audit is written inside the consume RPC (migration 348);
    // the handler must not add a second row of its own.
    const lockouts = codeState.audits.filter((a) => a.p_action === "auth.password_reset.lockout");
    expect(lockouts).toEqual([
      expect.objectContaining({ p_entity_id: USER_ID, p_after: { client_ip: "203.0.113.9" } }),
    ]);
  });

  it("maps a held account to the try-again-later error", async () => {
    const { requestId, code } = await issueRealCode();
    codeState.heldUsers.add(USER_ID);

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_HELD" });
  });

  it("answers a wrong code on a held account like any wrong code", async () => {
    const { requestId } = await issueRealCode();
    codeState.heldUsers.add(USER_ID);

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code: "000000",
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_CODE_INVALID" });
  });

  it("still reports success when cleanup fails, flagging it in the audit", async () => {
    mocks.cleanUpAfterReset.mockResolvedValue({ cleanupFailed: true, tenantId: null });
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true, portalAccount: false });
    expect(codeState.audits.at(-1)?.p_after).toMatchObject({ cleanup_failed: true });
  });

  it("tells the portal that a renter account was reset", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "renter" });
    if (!started.ok) throw new Error("start failed");
    await sendResetCode(contextFor(), { requestId: started.requestId, channel: "email" });
    const code = mocks.sendResetCodeEmail.mock.calls[0][1].code as string;

    const result = await confirmResetCode(contextFor(), {
      requestId: started.requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true, portalAccount: true });
  });

  it("never writes the code into a log line or an audit row", async () => {
    const { requestId, code } = await issueRealCode();
    await confirmResetCode(contextFor(), { requestId, code, newPassword: "N3w-passw0rd" });

    expect(JSON.stringify(codeState.audits)).not.toContain(code);
    expect(logged.join("\n")).not.toContain(code);
  });
});
