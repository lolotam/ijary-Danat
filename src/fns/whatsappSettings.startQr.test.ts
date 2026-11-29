import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

import {
  CLOUD_ID,
  COMPANY_ID,
  createFakeWhatsappDb,
  EVO_ID,
  jsonResponse,
  makeConnection,
  TEST_MASTER_KEY,
} from "@/fns/whatsappSettings.testkit";

const dbBoundary = vi.hoisted(() => ({
  client: null as unknown,
  permissionAllowed: true,
  deniedPermissions: new Set<string>(),
}));

vi.mock("@tanstack/react-start", () => {
  function makeFn() {
    const fn: any = (args?: { data?: unknown; context?: unknown }) =>
      fn._handler({
        data: fn._schema ? fn._schema.parse(args?.data) : args?.data,
        context: args?.context ??
          fn._context ?? {
            userId: "user-1",
            supabase: {
              rpc: vi.fn(async (fnName: string, params: { _code?: string }) => {
                if (fnName === "has_permission" && params?._code) {
                  const allowed =
                    dbBoundary.permissionAllowed && !dbBoundary.deniedPermissions.has(params._code);
                  return { data: allowed, error: null };
                }
                return { data: null, error: null };
              }),
            },
          },
      });
    fn.middleware = vi.fn().mockReturnValue(fn);
    fn.validator = vi.fn().mockImplementation((schema: any) => {
      fn._schema = schema;
      return fn;
    });
    fn.inputValidator = vi.fn().mockReturnValue(fn);
    fn.handler = vi.fn().mockImplementation((handler: any) => {
      fn._handler = handler;
      return fn;
    });
    return fn;
  }
  return {
    createServerFn: vi.fn().mockImplementation(() => makeFn()),
  };
});

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => {
    throw new Error("No active HTTP request in unit test");
  },
}));

vi.mock("@/integrations/supabase/auth-middleware", () => ({
  requireSupabaseAuth: vi.fn(),
}));

vi.mock("@/fns/requirePermission", () => ({
  requirePermission: vi.fn(async (_ctx: unknown, input: { code: string; refusal: string }) => {
    if (!dbBoundary.permissionAllowed || dbBoundary.deniedPermissions.has(input.code)) {
      throw new Error(input.refusal);
    }
  }),
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: () => dbBoundary.client,
}));

vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: COMPANY_ID,
    slug: "acme",
    status: "active",
    host: "acme.ijary.app",
  }),
}));

import { whatsappStartQr } from "@/fns/whatsappSettings";

/**
 * يبني قاعدة بيانات وهمية لشركة يكون فيها اتصال Cloud هو النشط،
 * لأن التبديل من Cloud إلى Evolution هو الحالة التي يجب حمايتها.
 */
function activeCloudDb() {
  const cloudRow = makeConnection({
    id: CLOUD_ID,
    method: "cloud_api",
    is_active: true,
    status: "connected",
    instance_name: null,
    last_qr: null,
  });
  const db = createFakeWhatsappDb([cloudRow]);
  dbBoundary.client = db.client;
  return db;
}

describe("whatsappStartQr", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbBoundary.permissionAllowed = true;
    dbBoundary.deniedPermissions = new Set();
    process.env.EVOLUTION_API_URL = "https://evo.example.test";
    process.env.EVOLUTION_API_KEY = "evo-global-key";
    process.env.APP_BASE_URL = "https://ijary.app";
    process.env.INTEGRATIONS_MASTER_KEY = TEST_MASTER_KEY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each([
    {
      scenario: "activates evolution_qr when Evolution returns a pairing QR",
      evolutionBodies: [{ base64: "qr-code-123" }],
      expected: { connectionId: EVO_ID, qr: "qr-code-123", status: "pairing" },
      activeMethods: ["evolution_qr"],
      evoStatus: "pairing",
      connectedNumber: null,
    },
    {
      // Regression: Evolution answered `pairing` with neither an open session
      // nor a QR, and activating there switched the company off its working
      // Cloud channel while the admin had nothing to scan.
      scenario: "keeps the active Cloud method when Evolution returns pairing without a QR",
      evolutionBodies: [{ instance: { state: "connecting" } }],
      expected: { connectionId: EVO_ID, qr: null, status: "pairing" },
      activeMethods: ["cloud_api"],
      evoStatus: "pairing",
      connectedNumber: null,
    },
    {
      scenario: "activates evolution_qr when the Evolution session is already connected",
      evolutionBodies: [
        { instance: { state: "open" } },
        [{ ownerJid: "96597950350@s.whatsapp.net" }],
      ],
      expected: { connectionId: EVO_ID, qr: null, status: "connected" },
      activeMethods: ["evolution_qr"],
      evoStatus: "connected",
      connectedNumber: "96597950350",
    },
  ])(
    "whatsappStartQr $scenario",
    async ({ evolutionBodies, expected, activeMethods, evoStatus, connectedNumber }) => {
      const db = activeCloudDb();

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ ok: true }, 201));
      for (const body of evolutionBodies) {
        fetchMock.mockResolvedValueOnce(jsonResponse(body, 200));
      }
      vi.stubGlobal("fetch", fetchMock);

      const res = await whatsappStartQr();

      expect(res).toEqual(expected);
      expect(db.rows.filter((r) => r.is_active).map((r) => r.method)).toEqual(activeMethods);
      const evoRow = db.rows.find((r) => r.method === "evolution_qr");
      expect(evoRow?.status).toBe(evoStatus);
      expect(evoRow?.connected_number).toBe(connectedNumber);
    },
  );

  test("whatsappStartQr does not activate evolution_qr when fetchEvolutionQr throws", async () => {
    const db = activeCloudDb();

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 201))
      .mockResolvedValueOnce(jsonResponse({ message: "Evolution unavailable" }, 502));
    vi.stubGlobal("fetch", fetchMock);

    await expect(whatsappStartQr()).rejects.toThrow();

    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(true);
    expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(false);
  });
});
