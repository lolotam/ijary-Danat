import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

import { encodeByteaHex } from "@/gateways/connectionStore.server";
import { encryptSecret } from "@/lib/secrets.server";

/**
 * يثبت أن حفظ إعدادات Resend يبلّغ دالة الحفظ بتدوير مفتاح الويب هوك فقط حين
 * تتغيّر بايتات المفتاح فعلاً، لا حين يُعاد حفظه أو تُغيَّر كتابته.
 */

const { state, COMPANY_ID } = vi.hoisted(() => ({
  COMPANY_ID: "00000000-0000-4000-8000-000000000010",
  state: {
    providerConfigs: [] as Record<string, unknown>[],
    secrets: [] as Record<string, unknown>[],
    rpcCalls: [] as Array<Record<string, unknown>>,
    /** يُفشل قراءة السرّ المشفّر وحدها، بعد نجاح قراءة أسماء الأسرار. */
    secretsReadError: null as { message: string } | null,
    /** خطأ تعيده دالة الحفظ، كما يرفعه Postgres. */
    rpcError: null as { message: string } | null,
  },
}));

vi.mock("@/company/companyClient.server", () => {
  function builder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let columns = "";
    const source = (): Record<string, unknown>[] =>
      table === "companies"
        ? [{ id: COMPANY_ID, email_sending_option: "resend" }]
        : table === "provider_configs"
          ? state.providerConfigs
          : state.secrets;
    const rows = () => source().filter((row) => filters.every((keep) => keep(row)));
    const chain: Record<string, unknown> = {
      select: (selected: string) => {
        columns = selected;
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
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (onFulfilled: (value: unknown) => unknown) =>
        Promise.resolve(
          columns.includes("ciphertext") && state.secretsReadError
            ? { data: null, error: state.secretsReadError }
            : { data: rows(), error: null },
        ).then(onFulfilled),
    };
    return chain;
  }
  const client = {
    from: builder,
    rpc: async (_fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push(args);
      if (state.rpcError) return { data: null, error: state.rpcError };
      return { data: { option: args.p_option, secrets_version: 2 }, error: null };
    },
  };
  return { companyClient: () => client };
});

const { saveCompanyEmailSettingsForCompany } = await import("@/fns/companyEmailSettings.server");

const KEY_BYTES = randomBytes(24).toString("base64");
const STORED_WEBHOOK = `whsec_${KEY_BYTES}`;

/** يخزّن صف Resend عند الإصدار 1 ومعه مفتاح API وسرّ ويب هوك مشفّران. */
function seedStoredResend(webhookSecret: string): void {
  state.providerConfigs = [
    { id: "pc-1", company_id: COMPANY_ID, provider: "resend", secrets_version: 1 },
  ];
  state.secrets = [
    ["api_key", "re_live_1111"],
    ["webhook_secret", webhookSecret],
  ].map(([name, plain]) => {
    const encrypted = encryptSecret(plain);
    return {
      owner_kind: "email",
      owner_id: "pc-1",
      version: 1,
      name,
      ciphertext: encodeByteaHex(encrypted.ciphertext),
      iv: encodeByteaHex(encrypted.iv),
      auth_tag: encodeByteaHex(encrypted.authTag),
      key_version: encrypted.keyVersion,
    };
  });
}

/** مراجعة الشركة بعد `seedStoredResend`: خيار Resend، وصفّه عند الإصدار 1، ولا صف SMTP. */
const STORED_REVISION = { option: "resend", resend: 1, smtp: null } as const;

/** يحفظ خيار Resend بسرّ الويب هوك المعطى ويعيد قيمة `p_webhook_rotated` المرسلة. */
async function rotatedFlagFor(webhookSecret: string | undefined): Promise<unknown> {
  await saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
    option: "resend",
    fromEmail: "billing@bayt.test",
    apiKey: webhookSecret === undefined ? "re_live_2222" : undefined,
    webhookSecret,
    expectedRevision: STORED_REVISION,
  } as never);
  return state.rpcCalls.at(-1)?.p_webhook_rotated;
}

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", randomBytes(32).toString("base64"));
  state.providerConfigs = [];
  state.secrets = [];
  state.rpcCalls = [];
  state.secretsReadError = null;
  state.rpcError = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("saveCompanyEmailSettingsForCompany webhook rotation verdict", () => {
  it.each([
    ["the same key re-typed", STORED_WEBHOOK, false],
    ["the same key without its whsec_ prefix", KEY_BYTES, false],
    ["a different signing key", `whsec_${randomBytes(24).toString("base64")}`, true],
    ["no webhook secret supplied (only the API key changes)", undefined, false],
  ])("reports %s as rotated=%s", async (_label, supplied, expected) => {
    seedStoredResend(STORED_WEBHOOK);
    expect(await rotatedFlagFor(supplied)).toBe(expected);
  });

  it("does not report a rotation on the first setup, when no key is stored", async () => {
    await saveCompanyEmailSettingsForCompany(COMPANY_ID, "actor-1", {
      option: "resend",
      fromEmail: "billing@bayt.test",
      apiKey: "re_live_1111",
      webhookSecret: STORED_WEBHOOK,
      expectedRevision: { option: "resend", resend: null, smtp: null },
    } as never);
    expect(state.rpcCalls[0].p_webhook_rotated).toBe(false);
  });

  it("counts a stored key that no longer decrypts as rotated", async () => {
    seedStoredResend(STORED_WEBHOOK);
    state.secrets[1].auth_tag = encodeByteaHex(Buffer.alloc(16));
    expect(await rotatedFlagFor(STORED_WEBHOOK)).toBe(true);
  });

  it("fails the save when the stored key cannot be read, instead of guessing a rotation", async () => {
    seedStoredResend(STORED_WEBHOOK);
    state.secretsReadError = { message: "connection reset" };
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(rotatedFlagFor(`whsec_${randomBytes(24).toString("base64")}`)).rejects.toThrow(
      "EMAIL_SETTINGS_READ_FAILED",
    );
    expect(state.rpcCalls).toEqual([]);
  });

  it("sends the revision its verdict was computed against, so a lost race is refused", async () => {
    seedStoredResend(STORED_WEBHOOK);
    await rotatedFlagFor(`whsec_${randomBytes(24).toString("base64")}`);
    expect(state.rpcCalls[0]).toMatchObject({
      p_webhook_rotated: true,
      p_expected_revision: STORED_REVISION,
    });
  });

  it("reports a conflicting concurrent save with the fixed code only", async () => {
    seedStoredResend(STORED_WEBHOOK);
    state.rpcError = {
      message:
        "EMAIL_SETTINGS_CONFLICT: the email settings changed since they were read (provider_configs)",
    };

    const failure = await rotatedFlagFor(STORED_WEBHOOK).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("EMAIL_SETTINGS_CONFLICT");
  });
});
