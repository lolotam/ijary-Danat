import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INTEGRATION_KEYS, type IntegrationKey } from "@/lib/integrationCatalog";

const mocks = vi.hoisted(() => ({
  resolveEmailSender: vi.fn(),
  loadQrConnection: vi.fn(),
  resolveAccountId: vi.fn(),
  resolveEvolutionCredentials: vi.fn(),
}));

vi.mock("@/fns/emailSender.server", () => ({ resolveEmailSender: mocks.resolveEmailSender }));
vi.mock("@/fns/evolutionSession.server", () => ({ loadQrConnection: mocks.loadQrConnection }));
vi.mock("@/lib/providers/evolution", () => ({
  resolveEvolutionCredentials: mocks.resolveEvolutionCredentials,
}));
vi.mock("@/fns/passwordResetAccount.server", () => ({
  resolveAccountId: mocks.resolveAccountId,
}));

const { accountDestinations, enabledResetChannels, loadCompanyResetChannels, loadResetAccount } =
  await import("@/fns/passwordResetDestinations.server");

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "33333333-3333-4333-8333-333333333333";

/** بيانات الجداول التي يقرؤها اكتشاف الوجهات، كما تراها شركة واحدة. */
let tables: {
  profiles: Array<Record<string, unknown>>;
  provider_configs: Array<Record<string, unknown>>;
  notification_templates: Array<Record<string, unknown>>;
};
let whatsappModule: boolean;
let hiddenIntegrations: Set<IntegrationKey>;

/**
 * يبني عميل شركة وهمياً يدعم select/eq/in/maybeSingle على الجداول أعلاه.
 */
function fakeDb() {
  return {
    rpc: async (fn: string) => {
      if (fn === "integration_visibility") {
        return {
          data: INTEGRATION_KEYS.map((key) => ({
            key,
            visible: !hiddenIntegrations.has(key),
          })),
          error: null,
        };
      }
      return { data: whatsappModule, error: null };
    },
    from(table: keyof typeof tables) {
      let rows = [...tables[table]];
      const chain = {
        select: () => chain,
        eq(key: string, value: unknown) {
          rows = rows.filter((row) => row[key] === value);
          return chain;
        },
        in(key: string, values: unknown[]) {
          rows = rows.filter((row) => values.includes(row[key]));
          return chain;
        },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (result: { data: unknown[]; error: null }) => void) =>
          resolve({ data: rows, error: null }),
      };
      return chain;
    },
  } as never;
}

/**
 * يبني صف ملف حساب نشط لموظف.
 */
function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: "owner@danat.com",
    phone: "51234567",
    tenant_id: null,
    is_active: true,
    preferred_locale: "ar",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  tables = { profiles: [profile()], provider_configs: [], notification_templates: [] };
  whatsappModule = true;
  hiddenIntegrations = new Set();
  mocks.resolveAccountId.mockResolvedValue(USER_ID);
  mocks.resolveEmailSender.mockResolvedValue({ providers: [{ provider: "resend" }] });
  mocks.loadQrConnection.mockResolvedValue({ status: "connected", instance_name: "inst-1" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("loadResetAccount", () => {
  it("finds an active staff account on the staff page", async () => {
    await expect(loadResetAccount(fakeDb(), "owner", "staff")).resolves.toEqual({
      id: USER_ID,
      email: "owner@danat.com",
      phone: "51234567",
      locale: "ar",
    });
  });

  it("does not find a renter on the staff page, nor staff on the portal", async () => {
    tables.profiles = [profile({ tenant_id: "renter-1" })];
    await expect(loadResetAccount(fakeDb(), "owner", "staff")).resolves.toBeNull();

    tables.profiles = [profile()];
    await expect(loadResetAccount(fakeDb(), "owner", "renter")).resolves.toBeNull();
  });

  it("does not find a deactivated account", async () => {
    tables.profiles = [profile({ is_active: false })];

    await expect(loadResetAccount(fakeDb(), "owner", "staff")).resolves.toBeNull();
  });

  it("does not find an identifier that resolves to nobody", async () => {
    mocks.resolveAccountId.mockResolvedValue(null);

    await expect(loadResetAccount(fakeDb(), "ghost", "staff")).resolves.toBeNull();
  });
});

describe("loadCompanyResetChannels", () => {
  it("offers email when the company has a sender", async () => {
    const channels = await loadCompanyResetChannels(fakeDb(), COMPANY_ID);

    expect(channels).toEqual({ email: true, whatsapp: null });
  });

  it("hides email when sender resolution fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.resolveEmailSender.mockRejectedValue(new Error("db down"));

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      email: false,
    });
  });

  it("offers WhatsApp through a connected Evolution session", async () => {
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
    ];

    const { whatsapp } = await loadCompanyResetChannels(fakeDb(), COMPANY_ID);

    expect(whatsapp).toMatchObject({ provider: "evolution_api", instanceName: "inst-1" });
  });

  it("hides WhatsApp when the Evolution session is not connected", async () => {
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
    ];
    mocks.loadQrConnection.mockResolvedValue({ status: "disconnected", instance_name: "inst-1" });

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      whatsapp: null,
    });
  });

  it("hides WhatsApp when the Evolution credentials the send needs are missing", async () => {
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
    ];
    mocks.resolveEvolutionCredentials.mockImplementationOnce(() => {
      throw new Error("Missing Evolution API key");
    });

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      whatsapp: null,
    });
    expect(console.warn).toHaveBeenCalledWith("[password-reset] WHATSAPP_RESET_ROUTE_UNUSABLE");
  });

  const CLOUD_CONFIG = {
    phone_number_id_env: "WHATSAPP_PHONE_NUMBER_ID",
    secret_env: "WHATSAPP_ACCESS_TOKEN",
  };

  it.each([
    { label: "no mapped template", config: CLOUD_CONFIG, template: null },
    {
      label: "a template without the code",
      config: CLOUD_CONFIG,
      template: { provider_param_keys: ["company_name"] },
    },
    {
      label: "a template asking for a variable the reset cannot fill",
      config: CLOUD_CONFIG,
      template: { provider_param_keys: ["code", "tenant_name"] },
    },
    { label: "missing credential references", config: {}, template: {} },
  ])("hides the Cloud API with $label", async ({ config, template }) => {
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "1234567890");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "token");
    tables.provider_configs = [
      { provider: "whatsapp_cloud_api", is_enabled: true, config, from_whatsapp: null },
    ];
    if (template) {
      tables.notification_templates = [
        {
          code: "password-reset-code",
          provider_template_name: "reset_code_v1",
          provider_param_keys: ["code"],
          ...template,
        },
      ];
    }

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      whatsapp: null,
    });
  });

  it("offers the Cloud API with credentials and a template carrying the code", async () => {
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "1234567890");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "token");
    tables.provider_configs = [
      {
        provider: "whatsapp_cloud_api",
        is_enabled: true,
        config: CLOUD_CONFIG,
        from_whatsapp: null,
      },
    ];
    tables.notification_templates = [
      {
        code: "password-reset-code",
        provider_template_name: "reset_code_v1",
        provider_param_keys: ["code", "minutes"],
      },
    ];

    const { whatsapp } = await loadCompanyResetChannels(fakeDb(), COMPANY_ID);

    expect(whatsapp).toMatchObject({ provider: "whatsapp_cloud_api" });
  });

  it("hides WhatsApp when the module is off for the company", async () => {
    whatsappModule = false;
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
    ];

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      whatsapp: null,
    });
  });

  it("skips a hidden Evolution provider and falls back to an enabled, visible Cloud API", async () => {
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "1234567890");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "token");
    hiddenIntegrations = new Set(["whatsapp_evolution"]);
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
      {
        provider: "whatsapp_cloud_api",
        is_enabled: true,
        config: CLOUD_CONFIG,
        from_whatsapp: null,
      },
    ];
    tables.notification_templates = [
      {
        code: "password-reset-code",
        provider_template_name: "reset_code_v1",
        provider_param_keys: ["code", "minutes"],
      },
    ];

    const { whatsapp } = await loadCompanyResetChannels(fakeDb(), COMPANY_ID);

    expect(whatsapp).toMatchObject({ provider: "whatsapp_cloud_api" });
  });

  it("hides WhatsApp when all enabled providers are hidden on the platform", async () => {
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "1234567890");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "token");
    hiddenIntegrations = new Set(["whatsapp_evolution", "whatsapp_cloud_api"]);
    tables.provider_configs = [
      { provider: "evolution_api", is_enabled: true, config: {}, from_whatsapp: null },
      {
        provider: "whatsapp_cloud_api",
        is_enabled: true,
        config: CLOUD_CONFIG,
        from_whatsapp: null,
      },
    ];
    tables.notification_templates = [
      {
        code: "password-reset-code",
        provider_template_name: "reset_code_v1",
        provider_param_keys: ["code", "minutes"],
      },
    ];

    await expect(loadCompanyResetChannels(fakeDb(), COMPANY_ID)).resolves.toMatchObject({
      whatsapp: null,
    });
  });
});

describe("accountDestinations", () => {
  const account = {
    id: USER_ID,
    email: "owner@danat.com",
    phone: "51234567",
    locale: "ar" as const,
  };
  const route = { provider: "evolution_api" as const, config: {}, from: null, instanceName: "i" };

  it("lists each channel both sides can use, in a fixed order", () => {
    expect(accountDestinations(account, { email: true, whatsapp: route })).toEqual([
      { channel: "email", address: "owner@danat.com" },
      { channel: "whatsapp", address: "+96551234567" },
    ]);
    expect(enabledResetChannels({ email: true, whatsapp: route })).toEqual(["email", "whatsapp"]);
  });

  it("never counts a synthetic sign-in address as an email", () => {
    const synthetic = { ...account, email: "u1@auth.ijary.invalid" };

    expect(accountDestinations(synthetic, { email: true, whatsapp: null })).toEqual([]);
  });

  it.each(["1234", "+44 7700 900123", "  "])(
    "offers no WhatsApp for %s, which does not normalize to a Kuwaiti mobile",
    (phone) => {
      const channels = accountDestinations(
        { ...account, phone },
        { email: false, whatsapp: route },
      );
      expect(channels).toEqual([]);
    },
  );

  it("hands the provider the E.164 form of a free-text number", () => {
    const typed = { ...account, phone: "00965 5123-4567" };
    expect(accountDestinations(typed, { email: false, whatsapp: route })).toEqual([
      { channel: "whatsapp", address: "+96551234567" },
    ]);
  });

  it("drops a channel the company cannot send on", () => {
    expect(
      accountDestinations(account, { email: false, whatsapp: null }).map((d) => d.channel),
    ).toEqual([]);
  });
});
