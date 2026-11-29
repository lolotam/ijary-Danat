import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformIntegrationRow } from "@/integrations/supabase/database.types";
import { INTEGRATION_KEYS } from "@/lib/integrationCatalog";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  isAdmin: true,
  rows: [] as PlatformIntegrationRow[],
  gateways: [] as Array<{ company_id: string; provider: string }>,
  providers: [] as Array<{ company_id: string; provider: string }>,
  gmail: [] as Array<{ company_id: string }>,
  whatsapp: [] as Array<{ company_id: string; method: string }>,
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("./requirePlatformAdmin.server", () => ({
  requirePlatformAdmin: async () => {
    if (!mocks.isAdmin) throw new Error("PLATFORM_ADMIN_REQUIRED");
    return { userId: ADMIN_ID };
  },
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      mocks.from(table);
      return {
        select: () => {
          if (table === "platform_integrations") {
            return {
              order: async () => ({ data: mocks.rows, error: null }),
            };
          }
          if (table === "gmail_connections") {
            return Promise.resolve({ data: mocks.gmail, error: null });
          }
          return {
            eq: async () => {
              if (table === "gateway_connections") {
                return { data: mocks.gateways, error: null };
              }
              if (table === "provider_configs") {
                return { data: mocks.providers, error: null };
              }
              if (table === "whatsapp_connections") {
                return { data: mocks.whatsapp, error: null };
              }
              return { data: [], error: null };
            },
          };
        },
      };
    },
    rpc: (name: string, args: unknown) => {
      mocks.rpc(name, args);
      const typed = args as {
        _key: PlatformIntegrationRow["key"];
        _visible: boolean;
        _actor: string;
      };
      return {
        single: async () => ({
          data: {
            key: typed._key,
            visible: typed._visible,
            updated_by: typed._actor,
            updated_at: "2026-11-29T12:00:00.000Z",
          },
          error: null,
        }),
      };
    },
  },
}));

import { platformListIntegrations, platformSetIntegrationVisibility } from "./integrations";

beforeEach(() => {
  mocks.isAdmin = true;
  mocks.rows = INTEGRATION_KEYS.map((key) => ({
    key,
    visible: true,
    updated_by: null,
    updated_at: "2026-11-29T10:00:00.000Z",
  }));
  mocks.gateways = [{ company_id: "c1", provider: "myfatoorah" }];
  mocks.providers = [
    { company_id: "c1", provider: "evolution_api" },
    { company_id: "c2", provider: "resend" },
  ];
  mocks.gmail = [{ company_id: "c1" }, { company_id: "c2" }];
  mocks.whatsapp = [{ company_id: "c1", method: "evolution_qr" }];
  mocks.from.mockReset();
  mocks.rpc.mockReset();
});

describe("platform integration visibility operations", () => {
  it("refuses non-platform-admin callers before any database read or write", async () => {
    mocks.isAdmin = false;

    await expect(platformListIntegrations()).rejects.toThrow("PLATFORM_ADMIN_REQUIRED");
    await expect(
      platformSetIntegrationVisibility({ key: "gmail", visible: false }),
    ).rejects.toThrow("PLATFORM_ADMIN_REQUIRED");
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("lists all 10 integrations with deduplicated company usage counts", async () => {
    const result = await platformListIntegrations();
    expect(result.map((row) => row.key)).toEqual([...INTEGRATION_KEYS]);
    const byKey = new Map(result.map((row) => [row.key, row]));
    expect(byKey.get("gmail")?.company_count).toBe(2);
    expect(byKey.get("myfatoorah")?.company_count).toBe(1);
    expect(byKey.get("email_resend")?.company_count).toBe(1);
    // c1 has both provider_configs(evolution_api) and whatsapp_connections(evolution_qr) -> deduplicated to 1.
    expect(byKey.get("whatsapp_evolution")?.company_count).toBe(1);
    expect(byKey.get("tap")?.company_count).toBe(0);
  });

  it("calls platform_set_integration_visibility RPC with actor id", async () => {
    const updated = await platformSetIntegrationVisibility({ key: "gmail", visible: false });
    expect(updated.key).toBe("gmail");
    expect(updated.visible).toBe(false);
    expect(mocks.rpc).toHaveBeenCalledWith("platform_set_integration_visibility", {
      _key: "gmail",
      _visible: false,
      _actor: ADMIN_ID,
    });
  });
});
