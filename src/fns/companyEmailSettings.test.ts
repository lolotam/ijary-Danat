import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

import { decodeByteaHex } from "@/gateways/connectionStore.server";
import { decryptSecret } from "@/lib/secrets.server";

/**
 * اختبارات وحدة إعدادات إرسال البريد للشركة: الصلاحيات، والتشفير، وحدّ رسائل الاختبار.
 */

const { state, COMPANY_ID, USER_ID, sendWithResendMock, sendWithSmtpMock, dnsLookup } = vi.hoisted(
  () => ({
    dnsLookup: vi.fn(),
    COMPANY_ID: "00000000-0000-4000-8000-000000000010",
    USER_ID: "00000000-0000-4000-8000-000000000099",
    sendWithResendMock: vi.fn(),
    sendWithSmtpMock: vi.fn(),
    state: {
      permissions: new Set<string>(["settings.integrations", "users.update"]),
      providerConfigs: [] as Record<string, unknown>[],
      secrets: [] as Record<string, unknown>[],
      auditLogsCount: 0,
      rpcErrors: {} as Record<string, string>,
      /** جدول تفشل قراءته، لمحاكاة فشل قراءة بعينها. */
      failingTable: null as string | null,
      resolveError: null as Error | null,
      rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
      resolvedSender: {
        option: "resend" as "platform" | "resend" | "smtp",
        mode: "own" as "own" | "platform" | "none",
        providers: [
          {
            provider: "resend" as "resend" | "smtp",
            config: { __decrypted_secret: "re_test_key" } as Record<string, unknown>,
            from: "billing@bayt.test",
          },
        ],
        from: "billing@bayt.test",
        replyTo: "hello@bayt.test" as string | null,
      },
    },
  }),
);

vi.mock("@tanstack/react-start", () => {
  // Each createServerFn() call gets its own chain; a shared one would let the
  // last registered handler answer for every server function in the module.
  const makeServerFn = () => {
    const fn: any = (input: { data: unknown }) =>
      fn._handler({
        data: input.data,
        context: {
          userId: USER_ID,
          supabase: {
            rpc: async (name: string, args: Record<string, unknown>) => {
              if (name === "has_permission") {
                return { data: state.permissions.has(String(args._code)), error: null };
              }
              return { data: null, error: null };
            },
          },
        },
      });
    fn.middleware = vi.fn().mockReturnValue(fn);
    fn.inputValidator = vi.fn().mockReturnValue(fn);
    fn.validator = vi.fn().mockReturnValue(fn);
    fn.handler = vi.fn().mockImplementation((h: any) => {
      fn._handler = h;
      return fn;
    });
    return fn;
  };
  return {
    createServerFn: vi.fn().mockImplementation(makeServerFn),
    createMiddleware: vi
      .fn()
      .mockReturnValue({ server: vi.fn().mockImplementation((m: any) => m) }),
  };
});

vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/fns/permissionAudit", () => ({ recordPermissionDenied: vi.fn() }));
vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: COMPANY_ID,
    slug: "bayt",
    status: "active",
    host: "bayt.ijary.app",
  }),
}));

vi.mock("@/fns/emailSender.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/fns/emailSender.server")>();
  return {
    ...actual,
    resolveEmailSender: vi.fn(async () => {
      if (state.resolveError) throw state.resolveError;
      return state.resolvedSender;
    }),
  };
});

vi.mock("@/lib/providers/resend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providers/resend")>()),
  sendWithResend: sendWithResendMock,
}));
vi.mock("@/lib/providers/smtp", () => ({ sendWithSmtp: sendWithSmtpMock }));
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));

vi.mock("@/company/companyClient.server", () => {
  function resultFor(table: string, filters: Array<(row: Record<string, unknown>) => boolean>) {
    const rows =
      table === "companies"
        ? [{ id: COMPANY_ID, email_sending_option: state.resolvedSender.option }]
        : table === "provider_configs"
          ? state.providerConfigs
          : table === "company_secrets"
            ? state.secrets
            : [];
    return rows.filter((row) => filters.every((keep) => keep(row)));
  }

  function builder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let isCountQuery = false;
    const chain: Record<string, unknown> = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.count === "exact") isCountQuery = true;
        return chain;
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      gte: () => chain,
      maybeSingle: () =>
        Promise.resolve({ data: resultFor(table, filters)[0] ?? null, error: null }),
      then: (onFulfilled: (value: unknown) => unknown) => {
        if (isCountQuery && table === "audit_logs") {
          return Promise.resolve({ count: state.auditLogsCount, error: null }).then(onFulfilled);
        }
        if (state.failingTable === table) {
          return Promise.resolve({ data: null, error: { code: "57014" } }).then(onFulfilled);
        }
        return Promise.resolve({ data: resultFor(table, filters), error: null }).then(onFulfilled);
      },
    };
    return chain;
  }

  const client = {
    from: (table: string) => builder(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, args });
      if (state.rpcErrors[fn]) return { data: null, error: { message: state.rpcErrors[fn] } };
      if (fn === "save_company_email_settings") {
        return { data: { option: args.p_option, secrets_version: 1 }, error: null };
      }
      if (fn === "reserve_company_email_test") {
        return state.auditLogsCount >= Number(args.p_limit)
          ? { data: null, error: { message: "EMAIL_TEST_RATE_LIMITED" } }
          : { data: null, error: null };
      }
      return { data: "audit-id-1", error: null };
    },
  };
  return { companyClient: () => client };
});

const { ResendRequestError } = await import("@/lib/providers/resend");
const { resolveEmailSender } = await import("@/fns/emailSender.server");
const { EmailSenderNotConfiguredError } = await import("@/lib/providers/types");
const {
  saveCompanyEmailSettings,
  saveCompanyEmailSettingsSchema,
  sendCompanyTestEmail,
  sendCompanyTestEmailSchema,
} = await import("./companyEmailSettings");

const MASTER_KEY = randomBytes(32).toString("base64");

/** مراجعة نموذج حُمّل والشركة على خيار Resend دون أي صف مزوّد بعد. */
const FIRST_SETUP = { option: "resend", resend: null, smtp: null } as const;

describe("companyEmailSettings", () => {
  beforeEach(() => {
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", MASTER_KEY);
    state.permissions = new Set(["settings.integrations", "users.update"]);
    state.providerConfigs = [];
    state.secrets = [];
    state.auditLogsCount = 0;
    state.rpcErrors = {};
    state.failingTable = null;
    state.resolveError = null;
    state.rpcCalls = [];
    state.resolvedSender = {
      option: "resend",
      mode: "own",
      providers: [
        {
          provider: "resend",
          config: { __decrypted_secret: "re_test_key" },
          from: "billing@bayt.test",
        },
      ],
      from: "billing@bayt.test",
      replyTo: "hello@bayt.test",
    };
    sendWithResendMock.mockReset().mockResolvedValue({ messageId: "msg-1" });
    sendWithSmtpMock.mockReset().mockResolvedValue({ messageId: "smtp-1" });
    dnsLookup.mockReset().mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("validates input schemas for all three options and test email", () => {
    const revision = { option: "resend", resend: 2, smtp: null };
    expect(
      saveCompanyEmailSettingsSchema.parse({ option: "platform", expectedRevision: revision }),
    ).toEqual({ option: "platform", expectedRevision: revision });
    // A save without the revision would skip the stale-form check, so it is refused.
    expect(() => saveCompanyEmailSettingsSchema.parse({ option: "platform" })).toThrowError();
    expect(() =>
      saveCompanyEmailSettingsSchema.parse({
        option: "smtp",
        fromEmail: "mail@bayt.test",
        host: "smtp.bayt.test",
        port: 70000,
        user: "u",
      }),
    ).toThrowError();
    expect(() => sendCompanyTestEmailSchema.parse({ to: "not-an-email" })).toThrowError();
  });

  it("requires both settings.integrations and users.update to save (D1)", async () => {
    state.permissions = new Set(["settings.integrations"]);
    await expect(saveCompanyEmailSettings({ data: { option: "platform" } })).rejects.toThrow(
      /user management/i,
    );

    state.permissions = new Set(["users.update"]);
    await expect(saveCompanyEmailSettings({ data: { option: "platform" } })).rejects.toThrow(
      /email settings/i,
    );
  });

  it("refuses to switch to the platform sender while it is unavailable, keeping the own sender", async () => {
    vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "");
    await expect(saveCompanyEmailSettings({ data: { option: "platform" } })).rejects.toThrow(
      "PLATFORM_EMAIL_UNAVAILABLE",
    );
    expect(state.rpcCalls.some((call) => call.fn === "save_company_email_settings")).toBe(false);
  });

  it("requires every secret on first setup of resend or smtp", async () => {
    await expect(
      saveCompanyEmailSettings({
        data: {
          option: "resend",
          fromEmail: "billing@bayt.test",
          apiKey: "re_123456",
          expectedRevision: FIRST_SETUP,
        },
      }),
    ).rejects.toThrow(/EMAIL_SECRET_REQUIRED/);

    await expect(
      saveCompanyEmailSettings({
        data: {
          option: "smtp",
          fromEmail: "mail@bayt.test",
          host: "smtp.bayt.test",
          port: 587,
          user: "mailer",
          expectedRevision: FIRST_SETUP,
        },
      }),
    ).rejects.toThrow(/EMAIL_SECRET_REQUIRED/);
  });

  it("encrypts supplied secrets and calls save_company_email_settings RPC", async () => {
    const res = await saveCompanyEmailSettings({
      data: {
        option: "resend",
        fromEmail: "billing@bayt.test",
        apiKey: "re_live_987654",
        webhookSecret: "whsec_secret_4321",
        expectedRevision: FIRST_SETUP,
      },
    });

    expect(res).toEqual({ option: "resend", secretsVersion: 1 });
    expect(state.rpcCalls).toHaveLength(1);
    const call = state.rpcCalls[0];
    expect(call.fn).toBe("save_company_email_settings");
    expect(call.args.p_option).toBe("resend");
    expect(call.args.p_from_email).toBe("billing@bayt.test");
    expect(call.args.p_actor_id).toBe(USER_ID);

    const secrets = call.args.p_secrets as Array<Record<string, unknown>>;
    expect(secrets).toHaveLength(2);
    expect(secrets[0].name).toBe("api_key");
    expect(secrets[0].last4).toBe("7654");
    expect(
      decryptSecret({
        ciphertext: decodeByteaHex(String(secrets[0].ciphertext)),
        iv: decodeByteaHex(String(secrets[0].iv)),
        authTag: decodeByteaHex(String(secrets[0].auth_tag)),
        keyVersion: Number(secrets[0].key_version),
      }),
    ).toBe("re_live_987654");
  });

  it("allows omitting unchanged secrets on subsequent save", async () => {
    state.providerConfigs = [
      { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 1 },
    ];
    state.secrets = [
      { owner_kind: "email", owner_id: "pc-1", version: 1, name: "api_key" },
      { owner_kind: "email", owner_id: "pc-1", version: 1, name: "webhook_secret" },
    ];

    await saveCompanyEmailSettings({
      data: {
        option: "resend",
        fromEmail: "new@bayt.test",
        apiKey: "re_rotated_1111",
        expectedRevision: { option: "resend", resend: 1, smtp: null },
      },
    });

    const secrets = state.rpcCalls[0].args.p_secrets as Array<Record<string, unknown>>;
    expect(secrets).toHaveLength(1);
    expect(secrets[0].name).toBe("api_key");
  });

  it("refuses a test send without users.update, before anything is sent (D1)", async () => {
    state.permissions = new Set(["settings.integrations"]);
    await expect(sendCompanyTestEmail({ data: { to: "admin@bayt.test" } })).rejects.toThrow(
      /test email/i,
    );
    expect(sendWithResendMock).not.toHaveBeenCalled();
  });

  it("returns EMAIL_TEST_RATE_LIMITED at 5 per hour and sends nothing", async () => {
    state.auditLogsCount = 5;
    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });
    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_RATE_LIMITED" });
    expect(sendWithResendMock).not.toHaveBeenCalled();
  });

  it("returns a fixed code when the reservation fails and logs no database text", async () => {
    state.rpcErrors.reserve_company_email_test = 'relation "secret_table" does not exist';
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toEqual({ ok: false, error: "EMAIL_TEST_RESERVATION_FAILED" });
    expect(sendWithResendMock).not.toHaveBeenCalled();
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("secret_table");
    expect(errorLog).toHaveBeenCalledWith("EMAIL_TEST_RESERVATION_FAILED", {
      companyId: COMPANY_ID,
    });
  });

  it("reserves in the admin's name, sends, and audits who started the test", async () => {
    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    // The result names the sender and the settings revision the send used.
    expect(result).toMatchObject({
      ok: true,
      from: "billing@bayt.test",
      replyTo: "hello@bayt.test",
      revision: { option: "resend" },
    });
    expect(sendWithResendMock).toHaveBeenCalledTimes(1);
    expect(state.rpcCalls.map((call) => call.fn)).toEqual([
      "reserve_company_email_test",
      "write_audit",
    ]);
    expect(state.rpcCalls[0].args).toEqual({
      p_actor_id: USER_ID,
      p_to: "admin@bayt.test",
      p_option: "resend",
      p_limit: 5,
    });
    expect(state.rpcCalls[1].args).toMatchObject({
      p_action: "email_settings.test",
      p_result: "success",
      p_error_code: null,
      p_after: { to: "admin@bayt.test", option: "resend", ok: true, initiated_by: USER_ID },
    });
  });

  it.each([
    [
      "a Resend 401",
      () => new ResendRequestError("Resend rejected (401): re_secret_abc123", 401, null),
      "EMAIL_TEST_AUTH_FAILED",
    ],
    [
      "an unverified Resend domain",
      () => new ResendRequestError("Resend rejected (403)", 403, "validation_error"),
      "EMAIL_TEST_SENDER_REJECTED",
    ],
    [
      "provider text carrying a key",
      () => new Error("Rejected Bearer re_secret_abc123"),
      "EMAIL_TEST_PROVIDER_ERROR",
    ],
  ])("maps %s to a fixed code and audits it", async (_label, makeError, code) => {
    sendWithResendMock.mockRejectedValueOnce(makeError());

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toEqual({ ok: false, error: code });
    expect(state.rpcCalls[1].args).toMatchObject({ p_result: "failure", p_error_code: code });
    expect(JSON.stringify(state.rpcCalls)).not.toContain("re_secret_abc123");
  });

  it.each([
    [
      "a missing credential",
      () => new EmailSenderNotConfiguredError("no encrypted credential"),
      "EMAIL_TEST_NOT_CONFIGURED",
    ],
    [
      "an undecryptable credential",
      () => new Error("bad auth tag"),
      "EMAIL_TEST_CREDENTIAL_UNREADABLE",
    ],
    [
      "a failed settings read",
      () => new Error("EMAIL_SETTINGS_READ_FAILED"),
      "EMAIL_TEST_RESERVATION_FAILED",
    ],
  ])("counts and audits %s found while resolving the sender", async (_label, makeError, code) => {
    state.resolveError = makeError();

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toEqual({ ok: false, error: code });
    expect(state.rpcCalls.map((call) => call.fn)).toEqual([
      "reserve_company_email_test",
      "write_audit",
    ]);
    expect(state.rpcCalls[1].args).toMatchObject({ p_error_code: code });
    expect(sendWithResendMock).not.toHaveBeenCalled();
  });

  it("reports the revision as unknown when a save lands while the sender is read", async () => {
    state.providerConfigs = [
      { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 1 },
    ];
    vi.mocked(resolveEmailSender).mockImplementationOnce(async () => {
      state.providerConfigs = [
        { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 2 },
      ];
      return state.resolvedSender as unknown as Awaited<ReturnType<typeof resolveEmailSender>>;
    });

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toMatchObject({ ok: true, revision: null });
  });

  it("still sends the test when the revision cannot be read after the sender is resolved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(resolveEmailSender).mockImplementationOnce(async () => {
      state.failingTable = "provider_configs";
      return state.resolvedSender as unknown as Awaited<ReturnType<typeof resolveEmailSender>>;
    });

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toMatchObject({ ok: true, revision: null });
    expect(sendWithResendMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a delivered test successful when the outcome audit fails to write", async () => {
    state.rpcErrors.write_audit = "audit insert failed";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

    expect(result).toMatchObject({ ok: true });
    expect(errorLog).toHaveBeenCalledWith("EMAIL_TEST_AUDIT_FAILED", { companyId: COMPANY_ID });
  });

  it("refuses to store an SMTP host that resolves to a private address (SSRF)", async () => {
    dnsLookup.mockResolvedValue([{ address: "172.18.0.4", family: 4 }]);
    await expect(
      saveCompanyEmailSettings({
        data: {
          option: "smtp",
          fromEmail: "mail@bayt.test",
          host: "redis",
          port: 587,
          user: "mailer",
          password: "pw",
          expectedRevision: FIRST_SETUP,
        },
      }),
    ).rejects.toThrow("SMTP_HOST_FORBIDDEN");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("rejects a non-SMTP port before anything connects", () => {
    expect(() =>
      saveCompanyEmailSettingsSchema.parse({
        option: "smtp",
        fromEmail: "mail@bayt.test",
        host: "smtp.bayt.test",
        port: 6379,
        user: "u",
      }),
    ).toThrowError(/SMTP_PORT_NOT_ALLOWED/);
  });

  it.each([
    [
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:587"), { code: "ESOCKET" }),
      "EMAIL_TEST_PROVIDER_ERROR",
    ],
    [
      Object.assign(new Error("535 AUTH failed for pass Hunter2-plain"), { code: "EAUTH" }),
      "EMAIL_TEST_AUTH_FAILED",
    ],
    [
      new Error("SMTP_HOST_FORBIDDEN: the SMTP host points to a private address."),
      "EMAIL_TEST_HOST_FORBIDDEN",
    ],
  ])(
    "reports an SMTP test failure as the fixed code %#, never the library text",
    async (failure, code) => {
      // The library text (refused vs timeout vs banner, or an echoed AUTH line)
      // would reveal what answers at a host, or the password itself.
      state.resolvedSender = {
        option: "smtp",
        mode: "own",
        providers: [
          {
            provider: "smtp",
            config: { host: "smtp.bayt.test", __decrypted_secret: "Hunter2-plain" },
            from: "billing@bayt.test",
          },
        ],
        from: "billing@bayt.test",
        replyTo: null,
      };
      sendWithSmtpMock.mockRejectedValueOnce(failure);

      const result = await sendCompanyTestEmail({ data: { to: "admin@bayt.test" } });

      expect(result).toEqual({ ok: false, error: code });
    },
  );
});
