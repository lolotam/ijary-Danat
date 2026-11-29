import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT,
  BOTH_CHANNELS,
  codeState,
  COMPANY,
  fakeCompanyClient,
  frozenClock,
  resetCodeState,
  USER_ID,
  WHATSAPP_QUOTA_MONTH,
} from "@/fns/passwordResetCode.testkit";

/**
 * ترتيب الكتابة في مسار الرمز (D7): التصريح المتأخر، والتعويض بعد الرفض، والانتظار بعد
 * الغموض، وحجز حصة واتساب قبل استبدال الرمز.
 */

const mocks = vi.hoisted(() => ({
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
  loadCompanyResetChannels: async () => BOTH_CHANNELS,
  loadCompanyResetChannel: async (_db: unknown, _companyId: string, channel: string) =>
    channel === "email"
      ? { email: true, whatsapp: null }
      : { email: false, whatsapp: BOTH_CHANNELS.whatsapp },
  loadResetAccount: async (_db: unknown, identifier: string) =>
    identifier === "owner" ? ACCOUNT : null,
  loadResetAccountById: async () => ACCOUNT,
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
  // The prepared sender forwards to the mock with the same arguments, so the
  // assertions read as before the message was prepared ahead of the quota.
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
}));
vi.mock("@/fns/publicBranding.server", () => ({
  readPublicBranding: async () => ({ nameAr: "دانات", nameEn: "Danat" }),
}));

const { confirmResetCode, sendResetCode, startResetCode } =
  await import("@/fns/passwordResetCode.server");

/**
 * يبني سياق طلب على مضيف شركة الاختبار.
 */
function contextFor() {
  return { company: COMPANY, clientIp: "203.0.113.9", clock: frozenClock(() => {}) };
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
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  mocks.sendResetCodeEmail.mockResolvedValue(undefined);
  mocks.sendResetCodeWhatsApp.mockResolvedValue(undefined);
  mocks.updateAuthUserById.mockResolvedValue({ error: null });
  mocks.cleanUpAfterReset.mockResolvedValue({ cleanupFailed: false, tenantId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("confirmResetCode write order", () => {
  it("issues the permit right before GoTrue and clears the flag in the finalize", async () => {
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true, portalAccount: false });
    expect(codeState.permits).toEqual([{ userId: USER_ID, attemptId: expect.any(String) }]);
    expect(codeState.clearFlags).toEqual([true]);
  });

  it("writes nothing and answers held when the reservation was taken over", async () => {
    const { requestId, code } = await issueRealCode();
    codeState.beforePermit = () => codeState.inflight.set(USER_ID, "newer-attempt");

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_HELD" });
    expect(mocks.updateAuthUserById).not.toHaveBeenCalled();
    // The newer attempt's reservation is untouched and the code stays spent:
    // the reopen is refused for a non-owning attempt.
    expect(codeState.inflight.get(USER_ID)).toBe("newer-attempt");
    expect(codeState.unconsumed).toEqual([]);
    expect(codeState.finalized).toEqual([]);
  });

  it("gives the code back when GoTrue definitively rejects the password", async () => {
    mocks.updateAuthUserById.mockResolvedValue({ error: { message: "weak", status: 422 } });
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "password",
    });

    expect(result).toEqual({ ok: false, error: "RESET_PASSWORD_REJECTED" });
    expect(codeState.unconsumed).toEqual([requestId]);
    expect(codeState.rows[0].consumed_at).toBeNull();
    expect(codeState.released).toEqual([{ userId: USER_ID, attemptId: expect.any(String) }]);
    expect(codeState.finalized).toEqual([]);
  });

  it("keeps the code spent and holds the account on an ambiguous outcome", async () => {
    mocks.updateAuthUserById.mockResolvedValue({ error: { message: "gateway", status: 504 } });
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_FAILED" });
    expect(codeState.heldUsers.has(USER_ID)).toBe(true);
    expect(mocks.auditAmbiguousReset).toHaveBeenCalledWith(expect.anything(), USER_ID, "email");
    expect(codeState.unconsumed).toEqual([]);
    expect(codeState.released).toEqual([]);
    expect(codeState.finalized).toEqual([]);
    expect(mocks.cleanUpAfterReset).not.toHaveBeenCalled();
  });
});

describe("sendResetCode WhatsApp quota", () => {
  it("keeps the delivered code working when the monthly quota is spent", async () => {
    const { requestId, code } = await issueRealCode();
    codeState.whatsappQuota = false;

    const sent = await sendResetCode(contextFor(), { requestId, channel: "whatsapp" });

    expect(sent).toEqual({ ok: true });
    expect(mocks.sendResetCodeWhatsApp).not.toHaveBeenCalled();
    expect(codeState.audits.at(-1)).toMatchObject({
      p_action: "auth.password_reset.request",
      p_error_code: "WHATSAPP_QUOTA_REACHED",
    });
    const confirmed = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });
    expect(confirmed).toEqual({ ok: true, portalAccount: false });
  });

  it("hands the reserved message back when the claim write fails, and audits the step", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    codeState.failUpdates = true;

    const sent = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "whatsapp",
    });

    expect(sent).toEqual({ ok: true });
    expect(mocks.sendResetCodeWhatsApp).not.toHaveBeenCalled();
    expect(codeState.whatsappRefundMonths).toEqual([WHATSAPP_QUOTA_MONTH]);
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "SEND_STEP_FAILED" });
  });

  it("keeps the message charged when the provider fails after a won claim", async () => {
    mocks.sendResetCodeWhatsApp.mockRejectedValue(new Error("provider down"));
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");

    await sendResetCode(contextFor(), { requestId: started.requestId, channel: "whatsapp" });

    expect(codeState.whatsappRefundMonths).toEqual([]);
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "DELIVERY_FAILED" });
  });

  it("charges no quota when the WhatsApp message cannot be prepared", async () => {
    mocks.prepareResetCodeWhatsApp.mockImplementationOnce(() => {
      throw new Error("template binding missing");
    });
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");

    await sendResetCode(contextFor(), { requestId: started.requestId, channel: "whatsapp" });

    expect(mocks.sendResetCodeWhatsApp).not.toHaveBeenCalled();
    expect(codeState.whatsappReserved).toBe(0);
    expect(codeState.whatsappRefundMonths).toEqual([]);
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "SEND_STEP_FAILED" });
  });
});

describe("sendResetCode while a password write of the user is in flight", () => {
  it("delivers nothing during the write and delivers on a resend once it is clear", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    const send = { requestId: started.requestId, channel: "whatsapp" as const };
    codeState.writeInFlightUsers.add(USER_ID);

    expect(await sendResetCode(contextFor(), send)).toEqual({ ok: true });
    expect(mocks.sendResetCodeWhatsApp).not.toHaveBeenCalled();
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "PASSWORD_WRITE_IN_FLIGHT" });
    expect(codeState.whatsappRefundMonths).toEqual([WHATSAPP_QUOTA_MONTH]);
    expect(codeState.rows[0]).toMatchObject({ user_id: USER_ID, code_hash: null, sends: 0 });

    codeState.writeInFlightUsers.clear();
    expect(await sendResetCode(contextFor(), send)).toEqual({ ok: true });
    expect(mocks.sendResetCodeWhatsApp).toHaveBeenCalledTimes(1);
  });
});
