import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * يثبت أن حفظ إعدادات البريد من نموذج قديم يُرفض قبل أي قراءة لسرّ محفوظ أو
 * أي كتابة، وأن فشل قراءة الإعدادات يظهر برمز ثابت دون نص قاعدة البيانات.
 *
 * Two admins load the card at revision 1; the first saves and the row moves to
 * revision 2. The second admin's form still carries revision 1, so reusing the
 * stored credentials for it would apply them to settings that admin never saw.
 */

const { state, COMPANY_ID } = vi.hoisted(() => ({
  COMPANY_ID: "00000000-0000-4000-8000-000000000011",
  state: {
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
    const filters: Array<{ column: string; value: unknown }> = [];
    const rows = () =>
      (table === "provider_configs" ? state.providerConfigs : state.secretNames).filter((row) =>
        filters.every((f) => row[f.column] === f.value),
      );
    const result = (single: boolean) => {
      if (table === "company_secrets") state.secretReads += 1;
      if (state.failingTable === table) return { data: null, error: RAW_ERROR };
      return { data: single ? (rows()[0] ?? null) : rows(), error: null };
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push({ column, value });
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
      // The real RPC bumps the version on every save that writes secrets.
      for (const row of state.providerConfigs) {
        row.secrets_version = (row.secrets_version as number) + 1;
      }
      return { data: { option: args.p_option, secrets_version: 2 }, error: null };
    },
  };
  return { companyClient: () => client };
});

const { saveCompanyEmailSettingsForCompany } = await import("@/fns/companyEmailSettings.server");

/** يحفظ خيار Resend بمفتاح API جديد من نموذج حُمّل عند المراجعة المعطاة. */
function saveResend(expectedRevision: number | null) {
  return saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
    option: "resend",
    fromEmail: "billing@bayt.test",
    apiKey: "re_live_3333",
    expectedRevision,
  } as never);
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", randomBytes(32).toString("base64"));
  state.providerConfigs = [
    { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 1 },
  ];
  state.secretNames = [
    { owner_kind: "email", owner_id: "pc-1", version: 1, name: "api_key" },
    { owner_kind: "email", owner_id: "pc-1", version: 1, name: "webhook_secret" },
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
  it("refuses the second admin's save from the old revision with no write", async () => {
    await saveResend(1);
    expect(state.rpcCalls).toHaveLength(1);
    expect(state.rpcCalls[0].p_expected_version).toBe(1);
    const readsAfterFirstSave = state.secretReads;

    await expect(saveResend(1)).rejects.toThrow("EMAIL_SETTINGS_CONFLICT");

    expect(state.rpcCalls).toHaveLength(1);
    // Only the secret-name listing ran; no stored credential was decrypted.
    expect(state.secretReads - readsAfterFirstSave).toBe(1);
  });

  it("refuses a first-setup save when a row appeared after the form loaded", async () => {
    await expect(saveResend(null)).rejects.toThrow("EMAIL_SETTINGS_CONFLICT");
    expect(state.rpcCalls).toEqual([]);
  });

  it("sends version 0 for a first setup when no row exists yet", async () => {
    state.providerConfigs = [];
    state.secretNames = [];
    await saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
      option: "resend",
      fromEmail: "billing@bayt.test",
      apiKey: "re_live_3333",
      webhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
      expectedRevision: null,
    } as never);
    expect(state.rpcCalls[0].p_expected_version).toBe(0);
  });

  it.each([
    ["provider_configs", "EMAIL_SETTINGS_PROVIDER_READ_FAILED"],
    ["company_secrets", "EMAIL_SETTINGS_SECRET_NAMES_READ_FAILED"],
  ])("reports a failed %s read with the fixed code only", async (table, event) => {
    state.failingTable = table;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const failure = await saveResend(1).catch((error: unknown) => error);

    expect((failure as Error).message).toBe("EMAIL_SETTINGS_READ_FAILED");
    expect(log).toHaveBeenCalledWith(event, { companyId: COMPANY_ID, code: "57014" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("raw detail");
    expect(state.rpcCalls).toEqual([]);
  });
});
