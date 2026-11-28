import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESET_RESPONSE_FLOOR_MS, type FloorClock } from "@/auth/passwordResetCode.server";
import {
  codeState,
  exhaustSlots,
  fakeCompanyClient,
  resetCodeState,
} from "@/fns/passwordResetCode.testkit";

const mocks = vi.hoisted(() => ({
  loadCompanyResetChannels: vi.fn(),
  loadResetAccount: vi.fn(),
  loadResetAccountById: vi.fn(),
  sendResetCodeEmail: vi.fn(),
  sendResetCodeWhatsApp: vi.fn(),
  updateAuthUserById: vi.fn(),
  signOutAuthUser: vi.fn(),
  clearMustChangePassword: vi.fn(),
  revokeOpenTokens: vi.fn(),
  holdAmbiguousReset: vi.fn(),
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: (companyId: string) => fakeCompanyClient(companyId),
}));
vi.mock("@/fns/passwordResetDestinations.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fns/passwordResetDestinations.server")>()),
  loadCompanyResetChannels: mocks.loadCompanyResetChannels,
  loadResetAccount: mocks.loadResetAccount,
  loadResetAccountById: mocks.loadResetAccountById,
}));
vi.mock("@/fns/passwordResetSenders.server", () => ({
  redactResetCode: (message: string, code: string) => message.split(code).join("[code]"),
  sendResetCodeEmail: mocks.sendResetCodeEmail,
  sendResetCodeWhatsApp: mocks.sendResetCodeWhatsApp,
}));
vi.mock("@/fns/passwordResetAccount.server", () => ({
  clearMustChangePassword: mocks.clearMustChangePassword,
  revokeOpenTokens: mocks.revokeOpenTokens,
  holdAmbiguousReset: mocks.holdAmbiguousReset,
}));
vi.mock("@/platform/authAdmin.server", () => ({
  updateAuthUserById: mocks.updateAuthUserById,
  signOutAuthUser: mocks.signOutAuthUser,
}));
vi.mock("@/fns/publicBranding.server", () => ({
  readPublicBranding: async () => ({ nameAr: "دانات", nameEn: "Danat" }),
}));

const { confirmResetCode, sendResetCode, startResetCode } =
  await import("@/fns/passwordResetCode.server");

const COMPANY = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "danat",
  status: "active" as const,
  host: "danat.localhost",
};
const OTHER_COMPANY = { ...COMPANY, id: "22222222-2222-4222-8222-222222222222", slug: "other" };
const USER_ID = "33333333-3333-4333-8333-333333333333";
const ACCOUNT = { id: USER_ID, email: "owner@danat.com", phone: "51234567", locale: "ar" as const };
const BOTH_CHANNELS = { email: true, whatsapp: { provider: "evolution_api", instanceName: "i1" } };

let slept: number[];
let logged: string[];

/**
 * يبني ساعة لا يمضي فيها وقت، فيكون كل انتظار هو الحدّ الأدنى كاملاً.
 */
function frozenClock(): FloorClock {
  return {
    now: () => 0,
    sleep: async (ms) => {
      slept.push(ms);
    },
  };
}

/**
 * يبني سياق طلب على مضيف الشركة المعطاة.
 */
function contextFor(company = COMPANY) {
  return { company, clientIp: "203.0.113.9", clock: frozenClock() };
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
  mocks.loadResetAccount.mockImplementation(async (_db, identifier: string) =>
    identifier === "owner" ? ACCOUNT : null,
  );
  mocks.loadResetAccountById.mockResolvedValue(ACCOUNT);
  mocks.sendResetCodeEmail.mockResolvedValue(undefined);
  mocks.updateAuthUserById.mockResolvedValue({ error: null });
  mocks.signOutAuthUser.mockResolvedValue({ error: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("startResetCode", () => {
  it("shows a real account its own masked destinations", async () => {
    const result = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });

    expect(result).toEqual({
      ok: true,
      requestId: expect.any(String),
      channels: [
        { channel: "email", masked: "o***@danat.com" },
        { channel: "whatsapp", masked: "****4567" },
      ],
    });
    expect(codeState.rows[0]).toMatchObject({ user_id: USER_ID, company_id: COMPANY.id });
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
    expect(codeState.rows[0].code_hash).toBeNull();
    expect(codeState.audits.at(-1)).toMatchObject({
      p_action: "auth.password_reset.request",
      p_result: "failure",
      p_error_code: "ACCOUNT_RATE_LIMITED",
    });
  });
});

describe("confirmResetCode", () => {
  it("sets the new password, then signs the account out everywhere", async () => {
    const { requestId, code } = await issueRealCode();

    const result = await confirmResetCode(contextFor(), {
      requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: true, portalAccount: false });
    expect(mocks.updateAuthUserById).toHaveBeenCalledWith(USER_ID, { password: "N3w-passw0rd" });
    expect(mocks.signOutAuthUser).toHaveBeenCalledWith(USER_ID);
    expect(mocks.revokeOpenTokens).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY.id,
      USER_ID,
      null,
    );
    expect(codeState.succeeded).toEqual([USER_ID]);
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

    const lockouts = codeState.audits.filter((a) => a.p_action === "auth.password_reset.lockout");
    expect(lockouts).toHaveLength(1);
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
    expect(mocks.holdAmbiguousReset).toHaveBeenCalledWith(expect.anything(), USER_ID, "email");
    expect(codeState.unconsumed).toEqual([]);
    expect(mocks.signOutAuthUser).not.toHaveBeenCalled();
  });

  it("still reports success when cleanup fails, flagging it in the audit", async () => {
    mocks.signOutAuthUser.mockResolvedValue({ error: { message: "gotrue down" } });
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
