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
 * حسم المُرسِل حين يصل حفظ للإعدادات أثناء قراءتها (مراجعة PR #6).
 *
 * The option lives on `companies` and the provider rows on `provider_configs`;
 * a save changes both in one transaction. This case lands saves after every
 * request the resolver makes, so any pairing read across requests shows.
 */

const { db, COMPANY_ID } = vi.hoisted(() => ({
  COMPANY_ID: "00000000-0000-4000-8000-000000000005",
  db: {
    company: {
      id: "00000000-0000-4000-8000-000000000005",
      name_ar: "شركة البيت",
      name_en: "Bayt Real Estate",
      email: "hello@bayt.test",
      email_sending_option: "resend" as "platform" | "resend" | "smtp",
    },
    providerConfigs: [] as Record<string, unknown>[],
    secrets: [] as Record<string, unknown>[],
    /** يُستدعى بعد كل طلب، ليحاكي حفظاً يصل بين الطلبات. */
    afterRequest: null as (() => void) | null,
  },
}));

vi.mock("@/company/companyClient.server", async () => {
  const { withEmbeddedProviders } = await import("./emailSenderEmbed.testkit");
  /** يبني استعلاماً وهمياً يرشّح الصفوف حسب `eq` و`in`. */
  function builder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let columns: string | undefined;
    /** يعيد الصفوف المطابقة للجدول المطلوب. */
    const rows = () => {
      const source =
        table === "companies"
          ? [withEmbeddedProviders(db.company, columns, db.providerConfigs)]
          : table === "provider_configs"
            ? db.providerConfigs
            : table === "company_secrets"
              ? db.secrets
              : [];
      return (source as Record<string, unknown>[]).filter((row) => filters.every((f) => f(row)));
    };
    const chain: Record<string, unknown> = {
      select: (requested?: string) => {
        columns = requested;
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
      maybeSingle: () => {
        const data = rows()[0] ?? null;
        db.afterRequest?.();
        return Promise.resolve({ data, error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown) => {
        const data = rows();
        db.afterRequest?.();
        return Promise.resolve({ data, error: null }).then(onFulfilled);
      },
    };
    return chain;
  }
  const client = { from: (table: string) => builder(table) };
  return { companyClient: () => client };
});

const { resolveEmailSender } = await import("./emailSender.server");

const RESEND_ROW = {
  id: "pc-resend",
  company_id: COMPANY_ID,
  provider: "resend",
  is_primary: true,
  from_email: "billing@bayt.test",
  config: {},
  secrets_version: 1,
};
const SMTP_ROW = {
  id: "pc-smtp",
  company_id: COMPANY_ID,
  provider: "smtp",
  is_primary: true,
  from_email: "mail@bayt.test",
  config: { host: "smtp.bayt.test", port: "587", user: "mailer@bayt.test" },
  secrets_version: 1,
};

/** يطبّق حفظاً ذرّياً كما يفعله `save_company_email_settings`: الخيار والصفوف معاً. */
function saveOption(option: "resend" | "smtp") {
  db.company.email_sending_option = option;
  db.providerConfigs = [
    { ...RESEND_ROW, is_enabled: option === "resend" },
    { ...SMTP_ROW, is_enabled: option === "smtp" },
  ];
}

/** يخزّن سرّاً مشفّراً لصف مزوّد كما يخزّنه التطبيق. */
function storeSecret(ownerId: string, name: string, plain: string) {
  const enc = encryptSecret(plain);
  db.secrets.push({
    owner_kind: "email",
    owner_id: ownerId,
    name,
    version: 1,
    ciphertext: encodeByteaHex(enc.ciphertext),
    iv: encodeByteaHex(enc.iv),
    auth_tag: encodeByteaHex(enc.authTag),
    key_version: enc.keyVersion,
  });
}

describe("resolveEmailSender with a save landing mid-read", () => {
  beforeEach(() => {
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", randomBytes(32).toString("base64"));
    db.secrets = [];
    db.afterRequest = null;
    saveOption("resend");
    storeSecret("pc-resend", "api_key", "re_company_key");
    storeSecret("pc-smtp", "password", "smtp_company_pass");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("two saves, Resend to SMTP and back, between requests still resolve the Resend sender", async () => {
    // Read across requests, the option could come from the Resend states and
    // the rows from the SMTP state between them: no enabled Resend row, so a
    // configured sender would report own_not_configured.
    const saves: Array<"resend" | "smtp"> = ["smtp", "resend"];
    db.afterRequest = () => {
      const next = saves.shift();
      if (next) saveOption(next);
    };

    const resolved = await resolveEmailSender({ companyId: COMPANY_ID, locale: "ar" });

    expect(resolved).toMatchObject({ option: "resend", mode: "own", from: "billing@bayt.test" });
    expect(resolved.providers.map((provider) => provider.provider)).toEqual(["resend"]);
  });
});
