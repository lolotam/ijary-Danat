import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PasswordPermitRejectedError } from "@/auth/passwordWrite.server";
import {
  ACCOUNT,
  BOTH_CHANNELS,
  codeState,
  COMPANY,
  fakeCompanyClient,
  frozenClock,
  resetCodeState,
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

/**
 * يبني سياق طلب على مضيف الشركة الافتراضية.
 */
function contextFor() {
  return { company: COMPANY, clientIp: "203.0.113.9", clock: frozenClock(() => {}) };
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  resetCodeState();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.loadCompanyResetChannels.mockResolvedValue(BOTH_CHANNELS);
  mocks.loadCompanyResetChannel.mockResolvedValue({ email: true, whatsapp: null });
  mocks.loadResetAccount.mockImplementation(async (_db, identifier: string) =>
    identifier === "owner" ? ACCOUNT : null,
  );
  mocks.loadResetAccountById.mockResolvedValue(ACCOUNT);
  mocks.sendResetCodeEmail.mockResolvedValue(undefined);
  mocks.updateAuthUserById.mockResolvedValue({ error: null });
  mocks.cleanUpAfterReset.mockResolvedValue({ cleanupFailed: false, tenantId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("confirmResetCode — definitive permit rejection", () => {
  it("returns RESET_FAILED, reopens the code, and skips ambiguous audit when permit is definitively rejected", async () => {
    const started = await startResetCode(contextFor(), { identifier: "owner", audience: "staff" });
    if (!started.ok) throw new Error("start failed");
    await sendResetCode(contextFor(), { requestId: started.requestId, channel: "email" });
    const code = mocks.sendResetCodeEmail.mock.calls.at(-1)?.[1].code as string;

    codeState.beforePermit = () => {
      throw new PasswordPermitRejectedError();
    };

    const result = await confirmResetCode(contextFor(), {
      requestId: started.requestId,
      code,
      newPassword: "N3w-passw0rd",
    });

    expect(result).toEqual({ ok: false, error: "RESET_FAILED" });
    expect(mocks.updateAuthUserById).not.toHaveBeenCalled();
    expect(mocks.auditAmbiguousReset).not.toHaveBeenCalled();
    expect(codeState.rows[0]?.consumed_at).toBeNull();
    expect(codeState.inflight.size).toBe(0);
  });
});
