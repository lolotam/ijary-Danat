import { describe, expect, it, vi } from "vitest";

import { isCompanyContextError } from "@/company/errors";
import { loadHiddenIntegrations, requireIntegrationVisible } from "@/company/requireIntegration";
import { INTEGRATION_KEYS } from "@/lib/integrationCatalog";

describe("requireIntegration", () => {
  it("resolves when integration_visible returns true", async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: true, error: null }),
    };

    await expect(requireIntegrationVisible(db as never, "gmail")).resolves.toBeUndefined();
    expect(db.rpc).toHaveBeenCalledWith("integration_visible", { _key: "gmail" });
  });

  it("throws CompanyContextError(INTEGRATION_HIDDEN) when integration_visible returns false", async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: false, error: null }),
    };

    await expect(requireIntegrationVisible(db as never, "myfatoorah")).rejects.toSatisfy(
      (err: unknown) =>
        isCompanyContextError(err, "INTEGRATION_HIDDEN") &&
        err.status === 403 &&
        err.details?.integrationKey === "myfatoorah",
    );
  });

  it("propagates RPC errors from integration_visible", async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } }),
    };

    await expect(requireIntegrationVisible(db as never, "gmail")).rejects.toThrow(
      "integration_visible(gmail) failed: db down",
    );
  });

  it("fails closed in loadHiddenIntegrations when integration_visibility errors", async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } }),
    };

    const hidden = await loadHiddenIntegrations(db as never);
    expect(hidden.size).toBe(INTEGRATION_KEYS.length);
    for (const key of INTEGRATION_KEYS) {
      expect(hidden.has(key)).toBe(true);
    }
  });

  it("returns only hidden or omitted keys from integration_visibility", async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({
        data: [
          { key: "gmail", visible: false },
          { key: "myfatoorah", visible: true },
        ],
        error: null,
      }),
    };

    const hidden = await loadHiddenIntegrations(db as never);
    expect(hidden.has("gmail")).toBe(true);
    expect(hidden.has("myfatoorah")).toBe(false);
    // Omitted keys fail closed.
    expect(hidden.has("tap")).toBe(true);
  });
});
