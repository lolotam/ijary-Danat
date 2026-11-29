import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EmbeddedSignupError, saveCloudCredentials } from "@/whatsapp/embeddedSignup";
import {
  COMPANY_ID,
  MASTER_KEY_B64,
  PHONE_NUMBER_ID,
  WABA_ID,
  createFakeDb,
  makeActiveEvolutionRow,
} from "@/whatsapp/embeddedSignup.testkit";

describe("WhatsApp Embedded Signup — evolution_qr guard", () => {
  beforeEach(() => {
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", MASTER_KEY_B64);
    vi.stubEnv("META_APP_ID", "meta-app-123");
    vi.stubEnv("META_APP_SECRET", "meta-secret-xyz");
    vi.stubEnv("META_EMBEDDED_SIGNUP_CONFIG_ID", "meta-config-456");
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    { mayReplaceEvolution: false, shouldSucceed: false, expectedEvoActive: true },
    { mayReplaceEvolution: true, shouldSucceed: true, expectedEvoActive: false },
  ])(
    "saveCloudCredentials with mayReplaceEvolution=$mayReplaceEvolution while evolution_qr is active",
    async ({ mayReplaceEvolution, shouldSucceed, expectedEvoActive }) => {
      const db = createFakeDb({ initialConnections: [makeActiveEvolutionRow()] });
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: PHONE_NUMBER_ID }] }), { status: 200 }),
      );

      const attempt = saveCloudCredentials(
        {
          companyId: COMPANY_ID,
          phoneNumberId: PHONE_NUMBER_ID,
          wabaId: WABA_ID,
          accessToken: "EAAG_manual_secret_4321",
          mayReplaceEvolution,
        },
        { db: db as never, lookupConnection: async () => null },
      );

      if (shouldSucceed) {
        const saved = await attempt;
        expect(saved.method).toBe("cloud_api");
        expect(saved.is_active).toBe(true);
      } else {
        await expect(attempt).rejects.toMatchObject({
          name: "EmbeddedSignupError",
          code: "ACTIVE_METHOD_CHANGED",
          message:
            "ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
        });
        await expect(attempt).rejects.toBeInstanceOf(EmbeddedSignupError);
      }

      expect(db.connections.find((c) => c.method === "evolution_qr")?.is_active).toBe(
        expectedEvoActive,
      );
    },
  );

  it("keeps the previously active row active when atomic switch fails with NUMBER_IN_USE", async () => {
    const activeCoex = {
      ...makeActiveEvolutionRow(),
      method: "cloud_coexistence" as const,
      instance_name: null,
      phone_number_id: "999888777666",
      waba_id: WABA_ID,
    };
    const db = createFakeDb({
      initialConnections: [activeCoex],
      simulatePhoneInUseConstraint: true,
    });
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: PHONE_NUMBER_ID }] }), { status: 200 }),
    );

    const attempt = saveCloudCredentials(
      {
        companyId: COMPANY_ID,
        phoneNumberId: PHONE_NUMBER_ID,
        wabaId: WABA_ID,
        accessToken: "EAAG_manual_secret_4321",
        mayReplaceEvolution: true,
      },
      { db: db as never, lookupConnection: async () => null },
    );

    await expect(attempt).rejects.toMatchObject({
      name: "EmbeddedSignupError",
      code: "NUMBER_IN_USE",
    });
    await expect(attempt).rejects.toBeInstanceOf(EmbeddedSignupError);

    expect(db.connections.find((c) => c.method === "cloud_coexistence")?.is_active).toBe(true);
    expect(db.connections.find((c) => c.method === "cloud_api")?.is_active).toBe(false);
  });
});
