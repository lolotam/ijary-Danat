import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveEmailSender: vi.fn(),
  sendWithResend: vi.fn(),
  sendWithSmtp: vi.fn(),
  sendWithEvolution: vi.fn(),
  resolveEvolutionCredentials: vi.fn(),
  sendWithWhatsApp: vi.fn(),
}));

vi.mock("@/fns/emailSender.server", () => ({ resolveEmailSender: mocks.resolveEmailSender }));
vi.mock("@/fns/publicBranding.server", () => ({
  readPublicBranding: async () => ({ nameAr: "دانات", nameEn: "Danat", logoUrl: null }),
}));
vi.mock("@/lib/providers/resend", () => ({ sendWithResend: mocks.sendWithResend }));
vi.mock("@/lib/providers/smtp", () => ({ sendWithSmtp: mocks.sendWithSmtp }));
vi.mock("@/lib/providers/evolution", () => ({
  sendWithEvolution: mocks.sendWithEvolution,
  resolveEvolutionCredentials: mocks.resolveEvolutionCredentials,
}));
vi.mock("@/lib/providers/whatsapp", () => ({ sendWithWhatsApp: mocks.sendWithWhatsApp }));

const {
  redactResetCode,
  refundResetWhatsAppQuota,
  reserveResetWhatsAppQuota,
  sendResetCodeEmail,
  prepareResetCodeWhatsApp,
} = await import("@/fns/passwordResetSenders.server");
const { buildIngestRow } = await import("@/fns/evolutionIngestRow");
const { RESET_CODE_REDACTED_BODY } = await import("@/lib/passwordResetCodeTemplates");

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const DELIVERY = { to: "owner@danat.com", locale: "ar" as const, code: "042913" };
const RESEND = { provider: "resend", config: { k: 1 }, from: "no-reply@danat.com" };
const SMTP = { provider: "smtp", config: { k: 2 }, from: "mail@danat.com" };

/**
 * يبني عميل قاعدة وهمياً يجيب على حجز حصة واتساب بالقيمة المعطاة.
 */
function quotaDb(result: { data: string | null; error: { message: string } | null }) {
  return { rpc: vi.fn(async () => result) } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("redactResetCode", () => {
  it("replaces every occurrence of the code", () => {
    expect(redactResetCode("rejected 042913 / 042913", "042913")).toBe("rejected [code] / [code]");
  });
});

describe("sendResetCodeEmail", () => {
  it("sends the code through the company's first provider", async () => {
    mocks.resolveEmailSender.mockResolvedValue({ providers: [RESEND], replyTo: "help@danat.com" });

    await sendResetCodeEmail(COMPANY_ID, DELIVERY);

    expect(mocks.resolveEmailSender).toHaveBeenCalledWith({ companyId: COMPANY_ID, locale: "ar" });
    const request = mocks.sendWithResend.mock.calls[0][0];
    expect(request).toMatchObject({
      to: ["owner@danat.com"],
      from: "no-reply@danat.com",
      replyTo: "help@danat.com",
    });
    expect(request.body).toContain("042913");
  });

  it("falls back to the next provider when the first one fails", async () => {
    mocks.resolveEmailSender.mockResolvedValue({ providers: [RESEND, SMTP] });
    mocks.sendWithResend.mockRejectedValue(new Error("resend down"));

    await sendResetCodeEmail(COMPANY_ID, DELIVERY);

    expect(mocks.sendWithSmtp).toHaveBeenCalledTimes(1);
  });

  it("throws with the code scrubbed when every provider fails", async () => {
    mocks.resolveEmailSender.mockResolvedValue({ providers: [SMTP] });
    mocks.sendWithSmtp.mockRejectedValue(new Error("550 rejected: your code is 042913"));

    await expect(sendResetCodeEmail(COMPANY_ID, DELIVERY)).rejects.toThrow(
      "550 rejected: your code is [code]",
    );
  });

  it("refuses when the company has no sender", async () => {
    mocks.resolveEmailSender.mockResolvedValue({ providers: [] });

    await expect(sendResetCodeEmail(COMPANY_ID, DELIVERY)).rejects.toThrow(/No email sender/);
  });
});

describe("prepareResetCodeWhatsApp", () => {
  const evolution = {
    provider: "evolution_api" as const,
    config: {},
    from: null,
    instanceName: "inst-1",
  };
  const whatsapp = { ...DELIVERY, to: "51234567", senderName: "دانات" };

  it("sends the spec text through the connected Evolution session", async () => {
    await prepareResetCodeWhatsApp(evolution, whatsapp)();

    expect(mocks.sendWithEvolution).toHaveBeenCalledWith(
      {
        config: {},
        from: null,
        to: "51234567",
        body: "رمز إعادة تعيين كلمة المرور في دانات: 042913. صالح لمدة 10 دقائق. لا تشاركه مع أحد.",
      },
      "inst-1",
    );
  });

  it("leaves no code in the inbox row when the echo lands before the send returns (D2)", async () => {
    // Evolution can fire the fromMe webhook while sendText is still awaiting
    // its HTTP response; the echo is mapped from the exact text we sent.
    let echoRow: Record<string, unknown> | null = null;
    mocks.sendWithEvolution.mockImplementation(async (request: { body: string }) => {
      echoRow = buildIngestRow({
        key: { id: "echo-1", remoteJid: "96551234567@s.whatsapp.net", fromMe: true },
        message: { conversation: request.body },
      });
    });

    await prepareResetCodeWhatsApp(evolution, whatsapp)();

    expect(echoRow).toMatchObject({ body: RESET_CODE_REDACTED_BODY, from_me: true });
    expect(JSON.stringify(echoRow)).not.toContain(DELIVERY.code);
  });

  it("scrubs the code from a provider error", async () => {
    mocks.sendWithEvolution.mockRejectedValue(new Error("bad body 042913"));

    await expect(prepareResetCodeWhatsApp(evolution, whatsapp)()).rejects.toThrow(
      "bad body [code]",
    );
  });

  const CLOUD_MAPPING = {
    allow_freeform: null,
    provider_language_code: null,
    provider_param_keys: ["code"],
    provider_template_name: "reset_code",
    twilio_content_sid: null,
    twilio_variable_keys: null,
  };
  const CLOUD_CONFIG = {
    phone_number_id_env: "WHATSAPP_PHONE_NUMBER_ID",
    secret_env: "WHATSAPP_ACCESS_TOKEN",
  };

  it.each([
    {
      label: "a missing credential reference",
      config: {},
      mapping: {},
      error: /missing phone_number_id_env/,
    },
    {
      label: "a template without the code parameter",
      config: CLOUD_CONFIG,
      mapping: { provider_param_keys: ["company_name"] },
      error: /not mapped with the code parameter/,
    },
    {
      label: "an unmapped template",
      config: CLOUD_CONFIG,
      mapping: { provider_template_name: null },
      error: /not mapped with the code parameter/,
    },
  ])("refuses $label before any provider call", ({ config, mapping, error }) => {
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "1234567890");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "token");
    const cloud = {
      provider: "whatsapp_cloud_api" as const,
      config,
      from: null,
      mapping: { ...CLOUD_MAPPING, ...mapping },
    };

    expect(() => prepareResetCodeWhatsApp(cloud, whatsapp)).toThrow(error);
    expect(mocks.sendWithWhatsApp).not.toHaveBeenCalled();
  });

  it("refuses an Evolution route whose credentials do not resolve, before any send", () => {
    mocks.resolveEvolutionCredentials.mockImplementationOnce(() => {
      throw new Error("Evolution provider config is missing api_base.");
    });

    expect(() => prepareResetCodeWhatsApp(evolution, whatsapp)).toThrow(/missing api_base/);
    expect(mocks.sendWithEvolution).not.toHaveBeenCalled();
  });
});

describe("reserveResetWhatsAppQuota", () => {
  it.each([
    { label: "null once the monthly quota is spent", data: null, expected: null },
    {
      label: "the charged month while the quota has room",
      data: "2026-10-01",
      expected: "2026-10-01",
    },
  ])("answers $label", async ({ data, expected }) => {
    await expect(reserveResetWhatsAppQuota(quotaDb({ data, error: null }))).resolves.toBe(expected);
  });

  it("throws a fixed code, never the database text, when the check fails", async () => {
    const failing = quotaDb({ data: null, error: { message: "relation secret_table" } });

    await expect(reserveResetWhatsAppQuota(failing)).rejects.toThrow(
      "reserve_reset_whatsapp_quota failed: WHATSAPP_QUOTA_CHECK_FAILED",
    );
  });
});

describe("refundResetWhatsAppQuota", () => {
  it("hands the message back to the month it was charged to", async () => {
    const db = quotaDb({ data: null, error: null });

    await refundResetWhatsAppQuota(db, "2026-10-01");

    expect((db as { rpc: ReturnType<typeof vi.fn> }).rpc).toHaveBeenCalledWith(
      "refund_whatsapp_quota",
      { p_month: "2026-10-01" },
    );
  });
});
