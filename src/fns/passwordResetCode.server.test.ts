import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESET_RESPONSE_FLOOR_MS } from "@/auth/passwordResetCode.server";
import {
  ACCOUNT,
  BOTH_CHANNELS,
  codeState,
  COMPANY,
  exhaustSlots,
  fakeCompanyClient,
  frozenClock,
  OTHER_COMPANY,
  resetCodeState,
  USER_ID,
  WHATSAPP_QUOTA_MONTH,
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

describe("startResetCode", () => {
  it("shows a username only the generic labels, never the stored contacts", async () => {
    const result = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });

    expect(result).toEqual({
      ok: true,
      requestId: expect.any(String),
      channels: [
        { channel: "email", masked: null },
        { channel: "whatsapp", masked: null },
      ],
    });
    expect(codeState.rows[0]).toMatchObject({ user_id: USER_ID, company_id: COMPANY.id });
  });

  it("masks the typed email, not the stored one", async () => {
    mocks.loadResetAccount.mockResolvedValue(ACCOUNT);

    const result = await startResetCode(contextFor(), {
      identifier: "Owner@Danat.com",
      audience: "staff",
    });

    expect(result.ok && result.channels).toEqual([
      { channel: "email", masked: "o***@danat.com" },
      { channel: "whatsapp", masked: null },
    ]);
  });

  it("answers an unknown identifier in the same shape, with no account behind the row", async () => {
    const real = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    const ghost = await startResetCode(contextFor(), {
      identifier: "ghost@example.com",
      audience: "staff",
    });

    expect(Object.keys(ghost).sort()).toEqual(Object.keys(real).sort());
    expect(ghost.ok && ghost.channels.length).toBeGreaterThan(0);
    expect(codeState.rows[1].user_id).toBeNull();
  });

  it("treats a real account with no usable destination as unknown", async () => {
    mocks.loadResetAccount.mockResolvedValue({ ...ACCOUNT, email: null, phone: null });

    const result = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });

    expect(result.ok).toBe(true);
    expect(codeState.rows[0].user_id).toBeNull();
  });

  it("pads every answer to the response floor", async () => {
    await startResetCode(contextFor(), { identifier: "ghost", audience: "staff" });

    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
  });

  it("refuses with the rate-limit error and stores nothing", async () => {
    exhaustSlots("request");

    const result = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });

    expect(result).toEqual({ ok: false, error: "RESET_RATE_LIMITED" });
    expect(codeState.rows).toEqual([]);
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
  });
});

describe("sendResetCode", () => {
  it("sends a code to the real address and stores only its hash", async () => {
    const { requestId, code } = await issueRealCode();

    expect(mocks.sendResetCodeEmail).toHaveBeenCalledWith(COMPANY.id, {
      to: "owner@danat.com",
      locale: "ar",
      code,
    });
    const row = codeState.rows.find((r) => r.id === requestId);
    expect(row?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.code_hash).not.toContain(code);
    expect(codeState.audits.at(-1)).toMatchObject({
      p_action: "auth.password_reset.request",
      p_result: "success",
      p_after: { channel: "email", client_ip: "203.0.113.9" },
    });
  });

  it("acknowledges a decoy exactly like a real send, without sending anything", async () => {
    const ghost = await startResetCode(contextFor(), { identifier: "ghost", audience: "staff" });
    if (!ghost.ok) throw new Error("start failed");

    const result = await sendResetCode(contextFor(), {
      requestId: ghost.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
    expect(codeState.rows[0]).toMatchObject({ channel: "email", sends: 1, code_hash: null });
    expect(codeState.audits).toEqual([]);
  });

  it("hides a provider failure behind the same acknowledgement, audited server-side", async () => {
    mocks.sendResetCodeEmail.mockImplementation(async (_companyId, input: { code: string }) => {
      throw new Error(`provider rejected body containing ${input.code}`);
    });
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    slept = [];

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
    expect(codeState.audits.at(-1)).toMatchObject({
      p_result: "failure",
      p_error_code: "DELIVERY_FAILED",
    });
    const code = mocks.sendResetCodeEmail.mock.calls[0][1].code as string;
    expect(logged.join("\n")).not.toContain(code);
    expect(logged.join("\n")).toContain("[code]");
  });

  it("does not find a request minted on another company's host", async () => {
    const started = await startResetCode(contextFor(OTHER_COMPANY), {
      identifier: "owner",
      audience: "staff",
    });
    if (!started.ok) throw new Error("start failed");

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: false, error: "RESET_REQUEST_INVALID" });
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
  });

  it("refuses a request older than its 30-minute window", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    codeState.rows[0].created_at = new Date(Date.now() - 31 * 60_000).toISOString();

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: false, error: "RESET_REQUEST_INVALID" });
  });

  it.each(["owner", "ghost"])(
    "keys the visible send limit on the identifier hash, never the user id (%s)",
    async (identifier) => {
      const started = await startResetCode(contextFor(), { identifier, audience: "staff" });
      if (!started.ok) throw new Error("start failed");
      exhaustSlots("send", codeState.rows[0].identifier_hash);

      const result = await sendResetCode(contextFor(), {
        requestId: started.requestId,
        channel: "email",
      });

      expect(result).toEqual({ ok: false, error: "RESET_RATE_LIMITED" });
      expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
      expect(codeState.reservations.filter((r) => r.kind !== "request")).toEqual([
        { kind: "send", key: codeState.rows[0].identifier_hash },
      ]);
    },
  );

  it("delivers once when two sends race for the same request", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    const send = () =>
      sendResetCode(contextFor(), { requestId: started.requestId, channel: "email" });

    const results = await Promise.all([send(), send()]);

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(mocks.sendResetCodeEmail).toHaveBeenCalledOnce();
    expect(codeState.rows[0].sends).toBe(1);
  });

  it("answers a consumed request like a decoy: same acknowledgement, no delivery", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    codeState.rows[0].consumed_at = new Date().toISOString();

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
    expect(codeState.rows[0]).toMatchObject({ sends: 0, code_hash: null });
  });

  it("delivers nothing to an account no longer active in the company", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    mocks.loadResetAccountById.mockResolvedValue(null);

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
    expect(codeState.rows[0]).toMatchObject({ sends: 1, code_hash: null });
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "ACCOUNT_UNAVAILABLE" });
  });

  it("hands the WhatsApp quota back when another send wins the claim", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    // A concurrent send claims the row between this one's read and its claim.
    mocks.loadCompanyResetChannel.mockImplementationOnce(async () => {
      codeState.rows[0].sends += 1;
      return { email: false, whatsapp: BOTH_CHANNELS.whatsapp };
    });

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "whatsapp",
    });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendResetCodeWhatsApp).not.toHaveBeenCalled();
    expect(codeState.whatsappReserved).toBe(0);
    expect(codeState.whatsappRefundMonths).toEqual([WHATSAPP_QUOTA_MONTH]);
    expect(codeState.audits.at(-1)).toMatchObject({ p_error_code: "SEND_RACE_LOST" });
  });

  it("resolves only the selected channel and sends WhatsApp to the E.164 number", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");

    await sendResetCode(contextFor(), { requestId: started.requestId, channel: "whatsapp" });

    expect(mocks.loadCompanyResetChannel).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY.id,
      "whatsapp",
    );
    expect(mocks.sendResetCodeWhatsApp).toHaveBeenCalledWith(
      BOTH_CHANNELS.whatsapp,
      expect.objectContaining({ to: "+96551234567" }),
    );
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
  });

  it("answers a real account past its hidden per-user cap like a decoy and delivers nothing", async () => {
    // Another identifier of the same account already spent the user's sends:
    // the browser must see the same acknowledgement an unknown account gets.
    exhaustSlots("user_send", USER_ID);
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    slept = [];

    const result = await sendResetCode(contextFor(), {
      requestId: started.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
    expect(mocks.sendResetCodeEmail).not.toHaveBeenCalled();
    expect(codeState.rows[0]).toMatchObject({
      code_hash: null,
      sends: 1,
      last_sent_at: expect.any(String),
      expires_at: expect.any(String),
    });
    expect(codeState.audits.at(-1)).toMatchObject({
      p_action: "auth.password_reset.request",
      p_result: "failure",
      p_error_code: "ACCOUNT_RATE_LIMITED",
    });
  });
});

describe("skipped and decoy claims", () => {
  it("keeps the earlier code verifiable when a resend is skipped past the hidden cap", async () => {
    const { requestId, code } = await issueRealCode();
    const before = { ...codeState.rows[0] };
    exhaustSlots("user_send", USER_ID);

    await sendResetCode(contextFor(), { requestId, channel: "whatsapp" });

    expect(codeState.rows[0]).toMatchObject({
      code_hash: before.code_hash,
      channel: before.channel,
      expires_at: before.expires_at,
      sends: before.sends + 1,
    });
    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });
    expect(result).toEqual({ ok: true, portalAccount: false });
  });

  it("answers a decoy whose claim fails with the same acknowledgement, logged by code", async () => {
    const ghost = await startResetCode(contextFor(), { identifier: "ghost", audience: "staff" });
    if (!ghost.ok) throw new Error("start failed");
    codeState.failUpdates = true;
    slept = [];

    const result = await sendResetCode(contextFor(), {
      requestId: ghost.requestId,
      channel: "email",
    });

    expect(result).toEqual({ ok: true });
    expect(slept).toEqual([RESET_RESPONSE_FLOOR_MS]);
    expect(logged).toContain("[password-reset] send failed: DELIVERY_TASK_FAILED");
  });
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
