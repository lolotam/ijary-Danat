import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  isAdmin: true,
  recentCount: 0,
  reserveError: null as string | null,
  auditError: null as string | null,
  writes: [] as Array<{ table: string; op: string; payload: unknown }>,
  from: vi.fn(),
  sendWithResend: vi.fn(),
  sendWithSmtp: vi.fn(),
}));

vi.mock("./requirePlatformAdmin.server", () => ({
  requirePlatformAdmin: async () => {
    if (!mocks.isAdmin) throw new Error("PLATFORM_ADMIN_REQUIRED");
    return { userId: ADMIN_ID };
  },
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async (fn: string, args: { p_limit: number }) => {
      if (fn !== "reserve_platform_email_test") return { error: null };
      if (mocks.reserveError) return { error: { message: mocks.reserveError } };
      return mocks.recentCount >= args.p_limit
        ? { error: { message: "EMAIL_TEST_RATE_LIMITED" } }
        : { error: null };
    },
    from: (table: string) => {
      mocks.from(table);
      return {
        insert: async (payload: unknown) => {
          if (mocks.auditError) return { error: { message: mocks.auditError } };
          mocks.writes.push({ table, op: "insert", payload });
          return { error: null };
        },
      };
    },
  },
}));

vi.mock("@/lib/providers/resend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providers/resend")>()),
  sendWithResend: mocks.sendWithResend,
}));

vi.mock("@/lib/providers/smtp", () => ({
  sendWithSmtp: mocks.sendWithSmtp,
}));

import { getPlatformEmailConfig, sendPlatformTestEmail } from "./platformEmail";

const SAVED_ENV = { ...process.env };

/** يعيد صفوف التدقيق المسجّلة أثناء الاختبار. */
function auditWrites(): Array<Record<string, unknown>> {
  return mocks.writes
    .filter((write) => write.table === "platform_audit_log")
    .map((write) => write.payload as Record<string, unknown>);
}

beforeEach(() => {
  mocks.isAdmin = true;
  mocks.recentCount = 0;
  mocks.reserveError = null;
  mocks.auditError = null;
  mocks.writes = [];
  mocks.from.mockReset();
  mocks.sendWithResend.mockReset().mockResolvedValue({ messageId: "msg-1" });
  mocks.sendWithSmtp.mockReset().mockResolvedValue({ messageId: "smtp-1" });
  process.env = { ...SAVED_ENV };
});

afterEach(() => {
  process.env = { ...SAVED_ENV };
});

describe("platformEmail", () => {
  it("refuses non-platform-admin callers before any DB or send call", async () => {
    mocks.isAdmin = false;

    await expect(getPlatformEmailConfig()).rejects.toThrow("PLATFORM_ADMIN_REQUIRED");
    await expect(sendPlatformTestEmail({ to: "admin@ijary.app" })).rejects.toThrow(
      "PLATFORM_ADMIN_REQUIRED",
    );
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.sendWithResend).not.toHaveBeenCalled();
    expect(mocks.sendWithSmtp).not.toHaveBeenCalled();
  });

  it("returns only last4 and never exposes full secrets for resend or smtp", async () => {
    process.env.PLATFORM_EMAIL_PROVIDER = "resend";
    process.env.PLATFORM_EMAIL_FROM = "noreply@ijary.app";
    process.env.RESEND_API_KEY = "re_live_super_secret_9876";
    process.env.PLATFORM_RESEND_WEBHOOK_SECRET = "whsec_platform_secret_4321";

    const resendConfig = await getPlatformEmailConfig();
    expect(resendConfig).toEqual({
      provider: "resend",
      from: "noreply@ijary.app",
      apiKeyLast4: "9876",
      webhookConfigured: true,
      webhookPath: "/api/public/webhooks/resend-platform",
    });
    expect(JSON.stringify(resendConfig)).not.toContain("re_live_super_secret");
    expect(JSON.stringify(resendConfig)).not.toContain("whsec_platform_secret");

    process.env.PLATFORM_EMAIL_PROVIDER = "smtp";
    process.env.SMTP_HOST = "smtp.ijary.app";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_USER = "mailer";
    process.env.SMTP_PASS = "very_secret_pass_5555";
    delete process.env.PLATFORM_RESEND_WEBHOOK_SECRET;

    const smtpConfig = await getPlatformEmailConfig();
    expect(smtpConfig).toEqual({
      provider: "smtp",
      from: "noreply@ijary.app",
      smtpHost: "smtp.ijary.app",
      smtpPort: 587,
      smtpUser: "mailer",
      smtpPassLast4: "5555",
      webhookConfigured: false,
      webhookPath: "/api/public/webhooks/resend-platform",
    });
    expect(JSON.stringify(smtpConfig)).not.toContain("very_secret_pass");
  });

  it("writes platform.email.test audit on success", async () => {
    process.env.PLATFORM_EMAIL_PROVIDER = "resend";
    process.env.PLATFORM_EMAIL_FROM = "noreply@ijary.app";
    process.env.RESEND_API_KEY = "re_live_super_secret_9876";

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendWithResend).toHaveBeenCalledTimes(1);
    expect(auditWrites()).toHaveLength(1);
    expect(auditWrites()[0]).toMatchObject({
      action: "platform.email.test",
      entity: "platform_email",
      entity_id: "resend",
      actor_id: ADMIN_ID,
      after: {
        to: "ops@ijary.app",
        provider: "resend",
        ok: true,
      },
    });
  });

  it("writes platform.email.test audit on failure with a fixed code and no provider text", async () => {
    process.env.PLATFORM_EMAIL_PROVIDER = "smtp";
    process.env.PLATFORM_EMAIL_FROM = "noreply@ijary.app";
    process.env.SMTP_HOST = "smtp.ijary.app";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_USER = "mailer";
    process.env.SMTP_PASS = "super_secret_smtp_pass";
    mocks.sendWithSmtp.mockRejectedValue(
      Object.assign(new Error("AUTH failed for password super_secret_smtp_pass"), {
        code: "EAUTH",
      }),
    );

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_AUTH_FAILED" });
    expect(auditWrites()).toHaveLength(1);
    expect(auditWrites()[0]).toMatchObject({
      action: "platform.email.test",
      entity: "platform_email",
      entity_id: "smtp",
      actor_id: ADMIN_ID,
      after: {
        to: "ops@ijary.app",
        provider: "smtp",
        ok: false,
        error_code: "EMAIL_TEST_AUTH_FAILED",
      },
    });
    expect(JSON.stringify(auditWrites()[0])).not.toContain("super_secret_smtp_pass");
  });

  it("returns EMAIL_TEST_NOT_CONFIGURED without a provider", async () => {
    delete process.env.PLATFORM_EMAIL_PROVIDER;

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_NOT_CONFIGURED" });
    expect(mocks.sendWithResend).not.toHaveBeenCalled();
  });

  it("returns EMAIL_TEST_RATE_LIMITED after 5 tests in the last hour", async () => {
    mocks.recentCount = 5;

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_RATE_LIMITED" });
    expect(mocks.sendWithResend).not.toHaveBeenCalled();
    expect(mocks.sendWithSmtp).not.toHaveBeenCalled();
    expect(auditWrites()).toEqual([]);
  });

  it("returns a fixed code when the reservation fails and logs no database text", async () => {
    mocks.reserveError = 'relation "platform_audit_log" is locked by pid 42';
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_RESERVATION_FAILED" });
    expect(mocks.sendWithResend).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith("PLATFORM_EMAIL_TEST_RESERVATION_FAILED");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("pid 42");
    errorLog.mockRestore();
  });

  it("keeps a delivered test successful when the outcome audit fails to write", async () => {
    process.env.PLATFORM_EMAIL_PROVIDER = "resend";
    process.env.PLATFORM_EMAIL_FROM = "noreply@ijary.app";
    process.env.RESEND_API_KEY = "re_live_super_secret_9876";
    mocks.auditError = "insert failed";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await sendPlatformTestEmail({ to: "ops@ijary.app" });

    expect(result).toEqual({ ok: true });
    expect(mocks.sendWithResend).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith("PLATFORM_EMAIL_TEST_AUDIT_FAILED");
    errorLog.mockRestore();
  });
});
