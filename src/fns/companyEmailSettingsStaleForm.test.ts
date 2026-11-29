import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

/**
 * يثبت أن حفظ إعدادات البريد من نموذج قديم يُرفض قبل أي قراءة لسرّ محفوظ أو
 * أي كتابة، وأن فشل قراءة الإعدادات يظهر برمز ثابت دون نص قاعدة البيانات.
 *
 * The revision is company-wide: the active option plus both provider row
 * versions. Two admins load the card while the company sends through SMTP;
 * the first switches it to Resend. The second admin's SMTP form and Platform
 * form both still describe the SMTP choice, so either save would undo a
 * switch that admin never saw.
 */

const { state, COMPANY_ID } = vi.hoisted(() => ({
  COMPANY_ID: "00000000-0000-4000-8000-000000000011",
  state: {
    option: "smtp" as string,
    providerConfigs: [] as Record<string, unknown>[],
    secretNames: [] as Record<string, unknown>[],
    rpcCalls: [] as Array<Record<string, unknown>>,
    /** عدد مرات قراءة جدول الأسرار، لإثبات أن الطلب القديم لا يصل إليها. */
    secretReads: 0,
    /** جدول تفشل قراءته بخطأ Postgres خام. */
    failingTable: null as string | null,
  },
}));

vi.mock("@/company/companyClient.server", () => {
  const RAW_ERROR = { code: "57014", message: "canceling statement: raw detail" };
  function builder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const source = (): Record<string, unknown>[] =>
      table === "companies"
        ? [{ id: COMPANY_ID, email_sending_option: state.option }]
        : table === "provider_configs"
          ? state.providerConfigs
          : state.secretNames;
    const result = (single: boolean) => {
      if (table === "company_secrets") state.secretReads += 1;
      if (state.failingTable === table) return { data: null, error: RAW_ERROR };
      const rows = source().filter((row) => filters.every((keep) => keep(row)));
      return { data: single ? (rows[0] ?? null) : rows, error: null };
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      maybeSingle: () => Promise.resolve(result(true)),
      then: (onFulfilled: (value: unknown) => unknown) =>
        Promise.resolve(result(false)).then(onFulfilled),
    };
    return chain;
  }
  const client = {
    from: builder,
    rpc: async (_fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push(args);
      // The real RPC sets the option and bumps the chosen row's version.
      state.option = args.p_option as string;
      const row = state.providerConfigs.find((r) => r.provider === args.p_option);
      if (row) row.secrets_version = (row.secrets_version as number) + 1;
      return { data: { option: args.p_option, secrets_version: row?.secrets_version ?? 0 } };
    },
  };
  return { companyClient: () => client };
});

const { saveCompanyEmailSettingsForCompany } = await import("@/fns/companyEmailSettings.server");

/** المراجعة التي حمّلها المشرفان قبل أي حفظ: SMTP مفعّل، وصفّا المزوّدين عند الإصدار 1. */
const LOADED = { option: "smtp", resend: 1, smtp: 1 } as const;

/** يحفظ خيار Resend بمفتاح API جديد من نموذج حُمّل عند المراجعة المعطاة. */
function saveResend(expectedRevision: unknown) {
  return saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
    option: "resend",
    fromEmail: "billing@bayt.test",
    apiKey: "re_live_3333",
    expectedRevision,
  } as never);
}

/** يحفظ خيار SMTP دون كلمة مرور جديدة، أي بإعادة استخدام كلمة المرور المحفوظة. */
function saveSmtp(expectedRevision: unknown) {
  return saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-2", {
    option: "smtp",
    fromEmail: "mailer@bayt.test",
    host: "smtp.bayt.test",
    port: 587,
    user: "mailer",
    expectedRevision,
  } as never);
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("PLATFORM_EMAIL_PROVIDER", "resend");
  vi.stubEnv("PLATFORM_EMAIL_FROM", "noreply@ijary.test");
  vi.stubEnv("RESEND_API_KEY", "re_platform_test");
  state.option = "smtp";
  state.providerConfigs = [
    { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 1 },
    { id: "pc-2", company_id: COMPANY_ID, provider: "smtp", secrets_version: 1 },
  ];
  state.secretNames = [
    { owner_kind: "email", owner_id: "pc-1", version: 1, name: "api_key" },
    { owner_kind: "email", owner_id: "pc-1", version: 1, name: "webhook_secret" },
    { owner_kind: "email", owner_id: "pc-2", version: 1, name: "smtp_password" },
  ];
  state.rpcCalls = [];
  state.secretReads = 0;
  state.failingTable = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("saveCompanyEmailSettingsForCompany stale-form protection", () => {
  it("sends the whole company revision to the RPC", async () => {
    await saveResend(LOADED);

    expect(state.rpcCalls).toHaveLength(1);
    expect(state.rpcCalls[0].p_expected_revision).toEqual(LOADED);
  });

  it.each([
    ["stale SMTP form", () => saveSmtp(LOADED)],
    [
      "stale Platform form",
      () =>
        saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-2", {
          option: "platform",
          expectedRevision: LOADED,
        }),
    ],
  ])(
    "refuses the second admin's %s after the first switched SMTP to Resend",
    async (_label, save) => {
      await saveResend(LOADED);
      const readsAfterSwitch = state.secretReads;

      await expect(save()).rejects.toThrow("EMAIL_SETTINGS_CONFLICT");

      expect(state.rpcCalls).toHaveLength(1);
      // Refused before the stored SMTP password was even listed.
      expect(state.secretReads).toBe(readsAfterSwitch);
    },
  );

  it("refuses a first-setup save when a row appeared after the form loaded", async () => {
    await expect(saveResend({ ...LOADED, resend: null })).rejects.toThrow(
      "EMAIL_SETTINGS_CONFLICT",
    );
    expect(state.rpcCalls).toEqual([]);
  });

  it("accepts a first setup when no row exists yet", async () => {
    state.option = "platform";
    state.providerConfigs = [];
    state.secretNames = [];
    const revision = { option: "platform", resend: null, smtp: null };
    await saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
      option: "resend",
      fromEmail: "billing@bayt.test",
      apiKey: "re_live_3333",
      webhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
      expectedRevision: revision,
    } as never);
    expect(state.rpcCalls[0].p_expected_revision).toEqual(revision);
  });

  it.each([
    ["companies", "EMAIL_SETTINGS_OPTION_READ_FAILED"],
    ["provider_configs", "EMAIL_SETTINGS_PROVIDERS_READ_FAILED"],
    ["company_secrets", "EMAIL_SETTINGS_SECRET_NAMES_READ_FAILED"],
  ])("reports a failed %s read with the fixed code only", async (table, event) => {
    state.failingTable = table;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const failure = await saveResend(LOADED).catch((error: unknown) => error);

    expect((failure as Error).message).toBe("EMAIL_SETTINGS_READ_FAILED");
    expect(log).toHaveBeenCalledWith(event, { companyId: COMPANY_ID, code: "57014" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("raw detail");
    expect(state.rpcCalls).toEqual([]);
  });
});
