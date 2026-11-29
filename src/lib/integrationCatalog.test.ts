import { describe, expect, it } from "vitest";

import { GATEWAY_PROVIDERS } from "@/gateways/types";
import {
  INTEGRATION_CATALOG,
  INTEGRATION_GROUPS,
  INTEGRATION_KEYS,
  integrationKeyForGateway,
  integrationKeyForProviderConfig,
  integrationKeyForWhatsappMethod,
  isIntegrationKey,
} from "./integrationCatalog";

describe("integrationCatalog", () => {
  it("defines the exact 10 integration keys with metadata in valid groups", () => {
    expect(INTEGRATION_KEYS).toEqual([
      "gmail",
      "myfatoorah",
      "tap",
      "upayments",
      "whatsapp_evolution",
      "whatsapp_cloud_api",
      "twilio",
      "postora",
      "email_resend",
      "email_smtp",
    ]);

    for (const key of INTEGRATION_KEYS) {
      const meta = INTEGRATION_CATALOG[key];
      expect(meta.key).toBe(key);
      expect(meta.labelKey).toBe(`integrationVisibility.items.${key}`);
      expect(meta.iconName.length).toBeGreaterThan(0);
      expect(INTEGRATION_GROUPS).toContain(meta.group);
    }
  });

  it("maps provider_configs providers to integration keys", () => {
    expect(integrationKeyForProviderConfig("smtp")).toBe("email_smtp");
    expect(integrationKeyForProviderConfig("resend")).toBe("email_resend");
    expect(integrationKeyForProviderConfig("evolution_api")).toBe("whatsapp_evolution");
    expect(integrationKeyForProviderConfig("whatsapp_cloud_api")).toBe("whatsapp_cloud_api");
    expect(integrationKeyForProviderConfig("twilio")).toBe("twilio");
    expect(integrationKeyForProviderConfig("postora")).toBe("postora");
  });

  it("maps gateway providers to matching integration keys", () => {
    for (const provider of GATEWAY_PROVIDERS) {
      expect(integrationKeyForGateway(provider)).toBe(provider);
    }
  });

  it("maps whatsapp connection methods to integration keys", () => {
    expect(integrationKeyForWhatsappMethod("evolution_qr")).toBe("whatsapp_evolution");
    expect(integrationKeyForWhatsappMethod("cloud_api")).toBe("whatsapp_cloud_api");
    expect(integrationKeyForWhatsappMethod("cloud_coexistence")).toBe("whatsapp_cloud_api");
  });

  it("validates integration keys via isIntegrationKey", () => {
    expect(isIntegrationKey("gmail")).toBe(true);
    expect(isIntegrationKey("platform")).toBe(false);
    expect(isIntegrationKey("unknown")).toBe(false);
  });
});
