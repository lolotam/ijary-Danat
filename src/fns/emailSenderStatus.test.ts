import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeByteaHex } from "@/gateways/connectionStore.server";
import { DECRYPTED_SECRET_KEY } from "@/lib/providers/types";
import { encryptSecret } from "@/lib/secrets.server";

/**
 * حالة مُرسِل البريد وحسمه بناءً على `companies.email_sending_option` (الترحيل 344).
 *
 * Verifies every option (`platform`, `resend`, `smtp`), every failure reason
 * (`platform_unavailable`, `own_not_configured`), that platform SMTP is never
 * used for companies, that env fallbacks are gone for own rows, and that
 * `getEmailSenderStatus` returns only `last4` and never ciphertext or plaintext.
 */

const { db, COMPANY_ID } = vi.hoisted(() => ({
  COMPANY_ID: "00000000-0000-4000-8000-000000000003",
  db: {
    company: {
      id: "00000000-0000-4000-8000-000000000003",
      name_ar: "شركة البيت",
      name_en: "Bayt Real Estate",
      email: "hello@bayt.test",
      email_sending_option: "platform" as "platform" | "resend" | "smtp",
    },
    providerConfigs: [] as Record<string, unknown>[],
    secrets: [] as Record<string, unknown>[],
    /** جدول تفشل قراءته بخطأ Postgres خام، لاختبار أن الخطأ لا يتسرّب. */
    failingTable: null as string | null,
  },
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const fn: any = (data: any) => fn._handler({ data, context: fn._context });
    fn.middleware = vi.fn().mockReturnValue(fn);
    fn.validator = vi.fn().mockReturnValue(fn);
    fn.handler = vi.fn().mockImplementation((h: any) => {
      fn._handler = h;
      return fn;
    });
    return fn;
  },
  createMiddleware: vi
    .fn()
    .mockReturnValue({ server: vi.fn().mockImplementation((fn: any) => fn) }),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));

vi.mock("@/company/companyClient.server", () => {
  function resultFor(
    table: string,
    filters: Array<
      | { kind: "eq"; column: string; value: unknown }
      | { kind: "in"; column: string; values: unknown[] }
    >,
  ) {
    const rows =
      table === "companies"
        ? [{ ...db.company, provider_configs: db.providerConfigs }]
        : table === "provider_configs"
          ? db.providerConfigs
          : table === "company_secrets"
            ? db.secrets
            : [];
    return rows.filter((row) =>
      filters.every((filter) =>
        filter.kind === "eq"
          ? row[filter.column] === filter.value
          : filter.values.includes(row[filter.column]),
      ),
    );
  }

  /** يعيد الصفوف، أو خطأ PostgREST بنص خام للجدول المعطّل عمداً. */
  function outcome(table: string, data: unknown) {
    return db.failingTable === table
      ? { data: null, error: { code: "57014", message: "canceling statement: raw detail" } }
      : { data, error: null };
  }

  function builder(table: string) {
    const filters: Array<
      | { kind: "eq"; column: string; value: unknown }
      | { kind: "in"; column: string; values: unknown[] }
    > = [];
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push({ kind: "eq", column, value });
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push({ kind: "in", column, values });
        return chain;
      },
      maybeSingle: () => Promise.resolve(outcome(table, resultFor(table, filters)[0] ?? null)),
      then: (onFulfilled: (value: unknown) => unknown) =>
        Promise.resolve(outcome(table, resultFor(table, filters))).then(onFulfilled),
    };
    return chain;
  }

  const client = { from: (table: string) => builder(table) };
  return {
    companyClient: () => client,
    serverCompanyClient: (companyId?: string) => ({
      companyId: companyId ?? COMPANY_ID,
      client,
    }),
  };
});

const { resolveEmailSender } = await import("./emailSender.server");
const { getEmailSenderStatus } = await import("./emailSenderStatus.server");

const MASTER_KEY = randomBytes(32).toString("base64");

function storeEncryptedSecret(ownerId: string, name: string, plain: string, version: number) {
  const enc = encryptSecret(plain);
  db.secrets.push({
    owner_kind: "email",
    owner_id: ownerId,
    name,
    version,
    ciphertext: encodeByteaHex(enc.ciphertext),
    iv: encodeByteaHex(enc.iv),
    auth_tag: encodeByteaHex(enc.authTag),
    key_version: enc.keyVersion,
    last4: plain.slice(-4),
  });
}

describe("getEmailSenderStatus & resolveEmailSender", () => {
  beforeEach(() => {
    db.company.email_sending_option = "platform";
    db.providerConfigs = [];
    db.secrets = [];
    db.failingTable = null;
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", MASTER_KEY);
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "");
    vi.stubEnv("RESEND_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("uses platform Resend when option is platform and Resend env is configured", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "resend");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "notifications@ijary.app");
    vi.stubEnv("RESEND_API_KEY", "re_platform_12345");

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status).toMatchObject({
      option: "platform",
      mode: "platform",
      from: '"Bayt Real Estate" <notifications@ijary.app>',
      replyTo: "hello@bayt.test",
      configured: true,
      last4: {},
    });
    expect(status.reason).toBeUndefined();
    expect(status.webhookPath).toBe(`/api/public/webhooks/resend/${COMPANY_ID}`);

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    expect(resolved.mode).toBe("platform");
    expect(resolved.providers).toHaveLength(1);
    expect(resolved.providers[0].provider).toBe("resend");
  });

  it("refuses platform SMTP for companies with reason platform_unavailable", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "smtp");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "notifications@ijary.app");

    const status = await getEmailSenderStatus(COMPANY_ID, "ar");
    expect(status).toMatchObject({
      option: "platform",
      mode: "none",
      reason: "platform_unavailable",
      from: null,
      configured: false,
    });

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "ar" });
    expect(resolved.mode).toBe("none");
    expect(resolved.reason).toBe("platform_unavailable");
    expect(resolved.providers).toEqual([]);
  });

  it("reports platform_unavailable when RESEND_API_KEY is missing", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "resend");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "notifications@ijary.app");

    const status = await getEmailSenderStatus(COMPANY_ID, "ar");
    expect(status.mode).toBe("none");
    expect(status.reason).toBe("platform_unavailable");
    expect(status.configured).toBe(false);
  });

  it("resolves own Resend with decrypted secret, last4, and webhookPath", async () => {
    db.company.email_sending_option = "resend";
    db.providerConfigs = [
      {
        id: "pc-resend",
        company_id: COMPANY_ID,
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "billing@bayt.test",
        config: {},
        secrets_version: 2,
      },
    ];
    storeEncryptedSecret("pc-resend", "api_key", "re_live_secret_9876", 2);
    storeEncryptedSecret("pc-resend", "webhook_secret", "whsec_abcdef1234", 2);

    const status = await getEmailSenderStatus(COMPANY_ID, "ar");
    expect(status).toEqual({
      option: "resend",
      mode: "own",
      from: "billing@bayt.test",
      replyTo: "hello@bayt.test",
      configured: true,
      platformAvailable: false,
      last4: { apiKey: "9876", webhookSecret: "1234" },
      savedFrom: { resend: "billing@bayt.test" },
      revision: { option: "resend", resend: 2, smtp: null },
      webhookPath: `/api/public/webhooks/resend/${COMPANY_ID}`,
    });
    expect(JSON.stringify(status)).not.toMatch(/re_live_secret_9876|whsec_abcdef1234|ciphertext/i);

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "ar" });
    expect(resolved.mode).toBe("own");
    expect(resolved.providers).toHaveLength(1);
    expect(resolved.providers[0].provider).toBe("resend");
    expect((resolved.providers[0].config as Record<string, unknown>)[DECRYPTED_SECRET_KEY]).toBe(
      "re_live_secret_9876",
    );
  });

  it("resolves own SMTP with decrypted password, last4, and smtp preview", async () => {
    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@bayt.test",
        config: { host: "smtp.bayt.test", port: "587", user: "mailer@bayt.test" },
        secrets_version: 1,
      },
    ];
    storeEncryptedSecret("pc-smtp", "password", "super_smtp_pass_4321", 1);

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status).toEqual({
      option: "smtp",
      mode: "own",
      from: "mail@bayt.test",
      replyTo: "hello@bayt.test",
      configured: true,
      platformAvailable: false,
      last4: { password: "4321" },
      savedFrom: { smtp: "mail@bayt.test" },
      smtp: { host: "smtp.bayt.test", port: 587, user: "mailer@bayt.test" },
      revision: { option: "smtp", resend: null, smtp: 1 },
      webhookPath: `/api/public/webhooks/resend/${COMPANY_ID}`,
    });

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    expect(resolved.mode).toBe("own");
    expect(resolved.providers[0].provider).toBe("smtp");
    expect((resolved.providers[0].config as Record<string, unknown>)[DECRYPTED_SECRET_KEY]).toBe(
      "super_smtp_pass_4321",
    );
  });

  it("drops env references from a company SMTP row so its sends stay on the SSRF-guarded path", async () => {
    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@bayt.test",
        config: {
          host: "smtp.bayt.test",
          port: "587",
          host_env: "SMTP_HOST",
          secret_env: "SMTP_PASS",
          user: "mailer@bayt.test",
        },
        secrets_version: 1,
      },
    ];
    storeEncryptedSecret("pc-smtp", "password", "super_smtp_pass_4321", 1);

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    const config = resolved.providers[0].config as Record<string, unknown>;
    expect(config).not.toHaveProperty("host_env");
    expect(config).not.toHaveProperty("secret_env");
    expect(config.host).toBe("smtp.bayt.test");
    expect(config.user).toBe("mailer@bayt.test");
  });

  it.each([
    ["the host lives only in host_env", { host_env: "SMTP_HOST", port: "587" }],
    ["the port lives only in port_env", { host: "smtp.bayt.test", port_env: "SMTP_PORT" }],
    ["the host is only tabs and line breaks", { host: "\t\n", port: "587" }],
    // The transport refuses every port off ALLOWED_SMTP_PORTS on every send.
    ["the port is off the transport's allowlist", { host: "smtp.bayt.test", port: "2526" }],
    ["the port is not digits", { host: "smtp.bayt.test", port: "587abc" }],
  ])("does not count an own SMTP row as usable when %s", async (_label, config) => {
    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@bayt.test",
        config: { ...config, user: "mailer@bayt.test" },
        secrets_version: 1,
      },
    ];
    storeEncryptedSecret("pc-smtp", "password", "super_smtp_pass_4321", 1);

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status).toMatchObject({ mode: "none", reason: "own_not_configured", configured: false });
    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    expect(resolved.mode).toBe("none");
  });

  it("does not count an own Resend row with a blank From as configured", async () => {
    db.company.email_sending_option = "resend";
    db.providerConfigs = [
      {
        id: "pc-resend",
        company_id: COMPANY_ID,
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "   ",
        config: {},
        secrets_version: 1,
      },
    ];
    storeEncryptedSecret("pc-resend", "api_key", "re_live_secret_9876", 1);

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status).toMatchObject({ mode: "none", reason: "own_not_configured", configured: false });
  });

  it("does not count an own row as configured when its credential is missing at the current version", async () => {
    db.company.email_sending_option = "resend";
    db.providerConfigs = [
      {
        id: "pc-resend",
        company_id: COMPANY_ID,
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "billing@bayt.test",
        config: {},
        secrets_version: 3,
      },
    ];
    // Only an older version holds the key; version 3 carries the webhook secret alone.
    storeEncryptedSecret("pc-resend", "api_key", "re_live_secret_9876", 2);
    storeEncryptedSecret("pc-resend", "webhook_secret", "whsec_abcdef1234", 3);

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status).toMatchObject({
      mode: "none",
      reason: "own_not_configured",
      from: null,
      configured: false,
    });
    await expect(resolveEmailSender({ companyId: COMPANY_ID, locale: "en" })).rejects.toMatchObject(
      {
        code: "email_sender_not_configured",
      },
    );
  });

  it("returns each own provider's saved From separately", async () => {
    db.company.email_sending_option = "resend";
    db.providerConfigs = [
      {
        id: "pc-resend",
        company_id: COMPANY_ID,
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "billing@bayt.test",
        config: {},
        secrets_version: 1,
      },
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: false,
        is_primary: false,
        from_email: "mail@bayt.test",
        config: { host: "smtp.bayt.test", port: "587", user: "mailer@bayt.test" },
        secrets_version: 1,
      },
    ];

    const status = await getEmailSenderStatus(COMPANY_ID, "en");
    expect(status.savedFrom).toEqual({ resend: "billing@bayt.test", smtp: "mail@bayt.test" });
  });

  it("returns none for a mismatched requiredOption before reading any credential", async () => {
    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@bayt.test",
        config: { host: "smtp.bayt.test", port: "587", user: "mailer@bayt.test" },
        secrets_version: 1,
      },
    ];
    // An unreadable credential: decrypting it would throw.
    storeEncryptedSecret("pc-smtp", "password", "super_smtp_pass_4321", 1);
    db.secrets[0].auth_tag = encodeByteaHex(Buffer.alloc(16));

    await expect(resolveEmailSender({ companyId: COMPANY_ID, locale: "en" })).rejects.toThrow();
    const resolved = await resolveEmailSender({
      companyId: COMPANY_ID,
      locale: "en",
      requiredOption: "resend",
    });
    expect(resolved).toMatchObject({ option: "smtp", mode: "none", providers: [] });
  });

  it("returns own_not_configured and does not fall back to platform or env secret_env", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "resend");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "notifications@ijary.app");
    vi.stubEnv("RESEND_API_KEY", "re_platform_key");

    db.company.email_sending_option = "resend";
    db.providerConfigs = [
      {
        id: "pc-resend",
        company_id: COMPANY_ID,
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "billing@bayt.test",
        config: { secret_env: "RESEND_API_KEY" },
        secrets_version: 0,
      },
    ];

    const status = await getEmailSenderStatus(COMPANY_ID, "ar");
    expect(status.mode).toBe("none");
    expect(status.reason).toBe("own_not_configured");
    expect(status.configured).toBe(false);

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "ar" });
    expect(resolved.mode).toBe("none");
    expect(resolved.reason).toBe("own_not_configured");
    expect(resolved.providers).toEqual([]);
  });

  it("ignores disabled own rows even if platform is configured", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "resend");
    vi.stubEnv("PLATFORM_EMAIL_FROM", "notifications@ijary.app");
    vi.stubEnv("RESEND_API_KEY", "re_platform_key");

    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: false,
        is_primary: false,
        from_email: "mail@bayt.test",
        config: { host: "smtp.bayt.test", port: "587", user: "mailer@bayt.test" },
        secrets_version: 1,
      },
    ];

    const status = await getEmailSenderStatus(COMPANY_ID, "ar");
    expect(status.mode).toBe("none");
    expect(status.reason).toBe("own_not_configured");
  });

  /** يخزّن صف SMTP مفعّلاً بالمضيف والمنفذ المعطيين (وأي إعداد إضافي) ومعه كلمة مرور مشفّرة. */
  function seedOwnSmtp(host: string | undefined, port: unknown, extra: object = {}): void {
    db.company.email_sending_option = "smtp";
    db.providerConfigs = [
      {
        id: "pc-smtp",
        company_id: COMPANY_ID,
        provider: "smtp",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@bayt.test",
        config: { host, port, user: "mailer@bayt.test", ...extra },
        secrets_version: 1,
      },
    ];
    storeEncryptedSecret("pc-smtp", "password", "super_smtp_pass_4321", 1);
  }

  it.each([
    ["127.0.0.1", 587, false],
    [" 10.1.2.3 ", 587, false],
    ["::1", 587, false],
    ["::ffff:10.0.0.1", 587, false],
    ["fe80::1%eth0", 587, false],
    // A colon that is not an IP literal: the send guard refuses it before any lookup.
    ["1::2::3", 587, false],
    ["smtp.bayt.test:587", 587, false],
    ["93.184.215.14", 587, true],
    ["smtp.bayt.test", "587.0", true],
    ["smtp.bayt.test", "0587", true],
    ["smtp.bayt.test", "587.5", false],
    ["smtp.bayt.test", "9".repeat(400), false],
    // Present but of no port type: invalid, never the 587 default.
    ["smtp.bayt.test", true, false],
    ["smtp.bayt.test", {}, false],
    ["smtp.bayt.test", [], false],
    ["smtp.bayt.test", null, true],
  ])("treats an own SMTP row on host %j port %j as usable=%s", async (host, port, usable) => {
    seedOwnSmtp(host, port);
    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    expect(resolved.mode).toBe(usable ? "own" : "none");
  });

  it.each<[string, unknown, Record<string, unknown>?]>([
    ["a boolean", true],
    ["an object", {}],
    ["an array", []],
    // Company sends drop `port_env`, so the env port is never the one used.
    ["blank with only a port_env", " ", { port_env: "SMTP_PORT" }],
  ])("previews a stored %s port as missing, not 587", async (_label, port, extra) => {
    seedOwnSmtp("smtp.bayt.test", port, extra);

    const status = await getEmailSenderStatus(COMPANY_ID, "en");

    expect(status.configured).toBe(false);
    expect(status.smtp?.port).toBeNull();
  });

  it("previews a legacy host_env and port_env row with a blank host and port, not 587", async () => {
    seedOwnSmtp(undefined, undefined, { host_env: "SMTP_HOST", port_env: "SMTP_PORT" });

    const status = await getEmailSenderStatus(COMPANY_ID, "en");

    expect(status.smtp).toEqual({ host: "", port: null, user: "mailer@bayt.test" });
  });

  it("rejects a stored port that overflowed JSON instead of defaulting it to 587", async () => {
    // PostgREST hands jsonb back as JSON text; a 400-digit number parses to Infinity.
    const { port } = JSON.parse(`{"port": ${"9".repeat(400)}}`) as { port: number };
    seedOwnSmtp("smtp.bayt.test", port);

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "en" });
    const status = await getEmailSenderStatus(COMPANY_ID, "en");

    expect(port).toBe(Infinity);
    expect(resolved.mode).toBe("none");
    expect(status.configured).toBe(false);
    expect(status.smtp?.port).toBeNull();
  });

  it("reports a failed settings read with the fixed code and logs only the company and code", async () => {
    seedOwnSmtp("smtp.bayt.test", 587);
    db.failingTable = "companies";
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const failure = await getEmailSenderStatus(COMPANY_ID, "en").catch((error: unknown) => error);

    expect((failure as Error).message).toBe("EMAIL_SETTINGS_READ_FAILED");
    expect(log).toHaveBeenCalledWith("EMAIL_SENDER_SETTINGS_READ_FAILED", {
      companyId: COMPANY_ID,
      code: "57014",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("raw detail");
    log.mockRestore();
  });
});
