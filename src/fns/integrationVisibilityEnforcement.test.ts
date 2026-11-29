import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isCompanyContextError } from "@/company/errors";
import type { Tables } from "@/integrations/supabase/database.types";
import type { IntegrationKey } from "@/lib/integrationCatalog";

const mocks = vi.hoisted(() => ({
  hiddenKeys: new Set<IntegrationKey>(),
  rpc: vi.fn(),
  saveGatewayCredentials: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const fn: Record<string, unknown> = {};
    const callable = (input: { data?: unknown; context?: unknown }) =>
      (fn._handler as (args: { data: unknown; context: unknown }) => Promise<unknown>)({
        data: input?.data,
        context: input?.context ?? { userId: "staff-1", claims: {} },
      });
    Object.assign(callable, {
      middleware: () => callable,
      validator: () => callable,
      handler: (h: (args: { data: unknown; context: unknown }) => Promise<unknown>) => {
        fn._handler = h;
        return callable;
      },
    });
    return callable;
  },
}));

vi.mock("@/integrations/supabase/auth-middleware", () => ({
  requireSupabaseAuth: {},
}));

vi.mock("@/fns/requirePermission", () => ({
  requirePermission: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/company/requireModule", () => ({
  requireModule: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: "company-1",
    slug: "ijary",
    status: "active",
    host: "ijary.ijary.app",
  }),
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: () => ({
    rpc: (name: string, args: { _key?: IntegrationKey }) => {
      mocks.rpc(name, args);
      if (name === "integration_visible" && args._key) {
        return Promise.resolve({ data: !mocks.hiddenKeys.has(args._key), error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
  }),
}));

vi.mock("@/gateways/connectionStore.server", () => ({
  decodeByteaHex: vi.fn(),
  loadGatewayConnection: vi.fn(),
  loadActiveGatewayConnection: vi.fn(),
  saveGatewayCredentials: mocks.saveGatewayCredentials,
}));

import { whatsappProvider } from "@/fns/dispatchWhatsAppChannel";
import { planSender, type EmailProviderRow } from "@/fns/emailSender.server";
import { gatewaySaveCredentials } from "@/fns/gatewaySettings";

const savedEnv = { ...process.env };

beforeEach(() => {
  mocks.hiddenKeys = new Set();
  mocks.rpc.mockClear();
  mocks.saveGatewayCredentials.mockClear();
  process.env.PLATFORM_EMAIL_PROVIDER = "resend";
  process.env.PLATFORM_EMAIL_FROM = "noreply@ijary.app";
  process.env.RESEND_API_KEY = "re_test_platform";
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe("integration visibility server enforcement", () => {
  it("planSender pauses own resend/smtp with mode none and reason integration_hidden when hidden", () => {
    const ownRows: EmailProviderRow[] = [
      {
        id: "p1",
        company_id: "company-1",
        provider: "resend",
        is_enabled: true,
        is_primary: true,
        from_email: "mail@danat.test",
        from_whatsapp: null,
        config: {},
        secrets_version: 1,
        webhook_previous_secret_version: null,
        webhook_secret_rotated_at: null,
        created_at: "",
        updated_at: "",
      },
      {
        id: "p2",
        company_id: "company-1",
        provider: "smtp",
        is_enabled: true,
        is_primary: false,
        from_email: "smtp@danat.test",
        from_whatsapp: null,
        config: { host: "smtp.danat.test", port: 587, user: "mailer" },
        secrets_version: 1,
        webhook_previous_secret_version: null,
        webhook_secret_rotated_at: null,
        created_at: "",
        updated_at: "",
      },
    ];

    const resendVisible = planSender(
      { displayName: "Danat", email: "info@danat.test", option: "resend" },
      ownRows,
      new Set(),
    );
    expect(resendVisible.mode).toBe("own");
    expect(resendVisible.option).toBe("resend");

    const resendHidden = planSender(
      { displayName: "Danat", email: "info@danat.test", option: "resend" },
      ownRows,
      new Set<IntegrationKey>(["email_resend"]),
    );
    expect(resendHidden).toMatchObject({
      option: "resend",
      mode: "none",
      reason: "integration_hidden",
      from: null,
      ownRow: null,
      platform: null,
    });

    const smtpHidden = planSender(
      { displayName: "Danat", email: "info@danat.test", option: "smtp" },
      ownRows,
      new Set<IntegrationKey>(["email_smtp"]),
    );
    expect(smtpHidden).toMatchObject({
      option: "smtp",
      mode: "none",
      reason: "integration_hidden",
      from: null,
      ownRow: null,
      platform: null,
    });
  });

  it("planSender keeps platform option working when email_resend is hidden", () => {
    const plan = planSender(
      { displayName: "Danat", email: "info@danat.test", option: "platform" },
      [],
      new Set<IntegrationKey>(["email_resend"]),
    );
    expect(plan.option).toBe("platform");
    expect(plan.mode).toBe("platform");
    expect(plan.platform).toBe("resend");
    expect(plan.from).toContain("noreply@ijary.app");
  });

  it("whatsappProvider skips hidden providers and returns null when none remain", () => {
    const makeRow = (
      provider: Tables<"provider_configs">["provider"],
    ): Tables<"provider_configs"> => ({
      id: `id-${provider}`,
      company_id: "company-1",
      provider,
      is_enabled: true,
      is_primary: true,
      from_email: null,
      from_whatsapp: "+96500000000",
      config: {},
      secrets_version: 1,
      webhook_previous_secret_version: null,
      webhook_secret_rotated_at: null,
      created_at: "",
      updated_at: "",
    });

    const configs = new Map<string, Tables<"provider_configs">>([
      ["evolution_api", makeRow("evolution_api")],
      ["twilio", makeRow("twilio")],
    ]);

    expect(whatsappProvider(configs as never, new Set())?.provider).toBe("evolution_api");
    expect(
      whatsappProvider(configs as never, new Set<IntegrationKey>(["whatsapp_evolution"]))?.provider,
    ).toBe("twilio");
    expect(
      whatsappProvider(configs as never, new Set<IntegrationKey>(["whatsapp_evolution", "twilio"])),
    ).toBeNull();
  });

  it("gatewaySaveCredentials refuses with INTEGRATION_HIDDEN when provider is hidden", async () => {
    mocks.hiddenKeys.add("myfatoorah");

    await expect(
      gatewaySaveCredentials({
        data: {
          provider: "myfatoorah",
          mode: "test",
          publicConfig: {},
          credentials: { apiKey: "secret-key" },
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isCompanyContextError(err, "INTEGRATION_HIDDEN") &&
        err.details?.integrationKey === "myfatoorah",
    );

    expect(mocks.saveGatewayCredentials).not.toHaveBeenCalled();
  });
});
