import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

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

  test("whatsappStartQr ensures Evolution instance, fetches QR, and activates evolution_qr", async () => {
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

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 201))
      .mockResolvedValueOnce(jsonResponse({ base64: "qr-code-123" }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const res = await whatsappStartQr();

    expect(res).toEqual({
      connectionId: EVO_ID,
      qr: "qr-code-123",
      status: "pairing",
    });
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(false);
    const evoRow = db.rows.find((r) => r.method === "evolution_qr");
    expect(evoRow?.is_active).toBe(true);
    expect(evoRow?.status).toBe("pairing");
  });

  test("whatsappStartQr does not activate evolution_qr when fetchEvolutionQr throws", async () => {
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
