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

import {
  whatsappActivate,
  whatsappCompleteEmbeddedSignup,
  whatsappDisconnect,
  whatsappSaveCloudCredentials,
  whatsappStartQr,
  whatsappStatus,
  type WhatsappSettingsStatus,
} from "@/fns/whatsappSettings";

describe("whatsappSettings", () => {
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
    { status: "pairing" as const, expectedQr: "secret-qr-payload" },
    { status: "connected" as const, expectedQr: null },
    { status: "disconnected" as const, expectedQr: null },
    { status: "error" as const, expectedQr: null },
  ])(
    "whatsappStatus exposes lastQr only when status is pairing ($status)",
    async ({ status, expectedQr }) => {
      const db = createFakeWhatsappDb([
        makeConnection({ status, connected_number: "96550001111" }),
      ]);
      dbBoundary.client = db.client;

      const result = await whatsappStatus();

      expect(result.active).toMatchObject({
        method: "evolution_qr",
        status,
        connectedNumber: "96550001111",
        lastSeenAt: "2026-11-27T11:30:00.000Z",
        lastQr: expectedQr,
      });
    },
  );

  test.each([
    {
      name: "whatsappStartQr",
      call: (ctx: unknown) =>
        (whatsappStartQr as unknown as (args: unknown) => Promise<unknown>)({ context: ctx }),
    },
    {
      name: "whatsappDisconnect",
      call: (ctx: unknown) =>
        (whatsappDisconnect as unknown as (args: unknown) => Promise<unknown>)({
          data: {},
          context: ctx,
        }),
    },
    {
      name: "whatsappActivate",
      call: (ctx: unknown) =>
        (whatsappActivate as unknown as (args: unknown) => Promise<unknown>)({
          data: { method: "cloud_api" },
          context: ctx,
        }),
    },
  ])(
    "$name rejects support impersonation sessions with SUPPORT_SESSION_FORBIDDEN",
    async ({ call }) => {
      dbBoundary.client = createFakeWhatsappDb().client;

      await expect(call({ claims: { impersonator: "admin-1" } })).rejects.toThrow(
        "SUPPORT_SESSION_FORBIDDEN",
      );
    },
  );

  test("whatsappActivate switches the active method atomically via RPC", async () => {
    const evoRow = makeConnection({ id: EVO_ID, method: "evolution_qr", is_active: true });
    const cloudRow = makeConnection({
      id: CLOUD_ID,
      method: "cloud_api",
      is_active: false,
      status: "connected",
      last_qr: null,
    });
    const db = createFakeWhatsappDb([evoRow, cloudRow]);
    dbBoundary.client = db.client;

    const activated = await whatsappActivate({ data: { method: "cloud_api" } });

    expect(activated.method).toBe("cloud_api");
    expect(activated.isActive).toBe(true);
    expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(false);
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(true);
  });

  test("whatsappDisconnect logs out Evolution instance and clears last_qr", async () => {
    const evoRow = makeConnection({
      id: EVO_ID,
      method: "evolution_qr",
      is_active: true,
      status: "connected",
    });
    const db = createFakeWhatsappDb([evoRow]);
    dbBoundary.client = db.client;

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const res = await whatsappDisconnect({ data: {} });

    expect(res).toEqual({ disconnected: true, status: "disconnected" });
    const updatedEvo = db.rows.find((r) => r.method === "evolution_qr");
    expect(updatedEvo?.status).toBe("disconnected");
    expect(updatedEvo?.last_qr).toBeNull();
  });

  test.each([
    {
      name: "whatsappStartQr",
      call: () => whatsappStartQr(),
    },
    {
      name: "whatsappDisconnect (evolution_qr)",
      call: () => whatsappDisconnect({ data: { method: "evolution_qr" } }),
    },
    {
      name: "whatsappDisconnect (active evolution_qr)",
      call: () => whatsappDisconnect({ data: {} }),
    },
    {
      name: "whatsappActivate (evolution_qr)",
      call: () => whatsappActivate({ data: { method: "evolution_qr" } }),
    },
  ])(
    "$name refuses a caller missing users.update or settings.integrations (D1)",
    async ({ call }) => {
      const evoRow = makeConnection({ id: EVO_ID, method: "evolution_qr", is_active: true });

      dbBoundary.client = createFakeWhatsappDb([evoRow]).client;
      dbBoundary.deniedPermissions = new Set(["users.update"]);
      await expect(call()).rejects.toThrow("You do not have permission");

      dbBoundary.client = createFakeWhatsappDb([evoRow]).client;
      dbBoundary.deniedPermissions = new Set(["settings.integrations"]);
      await expect(call()).rejects.toThrow("You do not have permission");
    },
  );

  test("whatsappActivate to cloud_api while evolution_qr is active refuses caller lacking users.update and keeps Evolution active (D1)", async () => {
    const evoRow = makeConnection({ id: EVO_ID, method: "evolution_qr", is_active: true });
    const cloudRow = makeConnection({
      id: CLOUD_ID,
      method: "cloud_api",
      is_active: false,
      status: "connected",
      last_qr: null,
    });
    const db = createFakeWhatsappDb([evoRow, cloudRow]);
    dbBoundary.client = db.client;
    dbBoundary.deniedPermissions = new Set(["users.update"]);

    await expect(whatsappActivate({ data: { method: "cloud_api" } })).rejects.toThrow(
      "You do not have permission",
    );
    expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(true);
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(false);
  });

  test("whatsappActivate to cloud_api while evolution_qr is active succeeds when caller has users.update (D1)", async () => {
    const evoRow = makeConnection({ id: EVO_ID, method: "evolution_qr", is_active: true });
    const cloudRow = makeConnection({
      id: CLOUD_ID,
      method: "cloud_api",
      is_active: false,
      status: "connected",
      last_qr: null,
    });
    const db = createFakeWhatsappDb([evoRow, cloudRow]);
    dbBoundary.client = db.client;
    dbBoundary.deniedPermissions = new Set();

    const activated = await whatsappActivate({ data: { method: "cloud_api" } });

    expect(activated.method).toBe("cloud_api");
    expect(activated.isActive).toBe(true);
    expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(false);
  });

  test.each([
    {
      name: "whatsappSaveCloudCredentials",
      call: () =>
        whatsappSaveCloudCredentials({
          data: {
            phoneNumberId: "pn-1",
            wabaId: "waba-1",
            accessToken: "token-1",
          },
        }),
    },
    {
      name: "whatsappCompleteEmbeddedSignup",
      call: () =>
        whatsappCompleteEmbeddedSignup({
          data: {
            code: "oauth-code-1",
            phoneNumberId: "pn-1",
            wabaId: "waba-1",
          },
        }),
    },
  ])(
    "$name refuses caller lacking users.update while evolution_qr is active (D1)",
    async ({ call }) => {
      const evoRow = makeConnection({ id: EVO_ID, method: "evolution_qr", is_active: true });
      const db = createFakeWhatsappDb([evoRow]);
      dbBoundary.client = db.client;
      dbBoundary.deniedPermissions = new Set(["users.update"]);

      await expect(call()).rejects.toThrow("You do not have permission");
      expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(true);
    },
  );

  test("whatsappActivate to cloud_api when active method is already cloud needs only settings.integrations", async () => {
    const coexistenceRow = makeConnection({
      id: EVO_ID,
      method: "cloud_coexistence",
      is_active: true,
      status: "connected",
      last_qr: null,
    });
    const cloudRow = makeConnection({
      id: CLOUD_ID,
      method: "cloud_api",
      is_active: false,
      status: "connected",
      last_qr: null,
    });
    const db = createFakeWhatsappDb([coexistenceRow, cloudRow]);
    dbBoundary.client = db.client;
    dbBoundary.deniedPermissions = new Set(["users.update"]);

    const activated = await whatsappActivate({ data: { method: "cloud_api" } });

    expect(activated.method).toBe("cloud_api");
    expect(activated.isActive).toBe(true);
  });

  test("whatsappStatus hides lastQr during pairing when caller lacks users.update, and shows it with both", async () => {
    const db = createFakeWhatsappDb([makeConnection({ status: "pairing", last_qr: "qr-secret" })]);
    dbBoundary.client = db.client;

    dbBoundary.deniedPermissions = new Set(["users.update"]);
    const settingsOnly = await whatsappStatus();
    expect(settingsOnly.active?.status).toBe("pairing");
    expect(settingsOnly.active?.lastQr).toBeNull();

    dbBoundary.deniedPermissions = new Set();
    const both = await whatsappStatus();
    expect(both.active?.status).toBe("pairing");
    expect(both.active?.lastQr).toBe("qr-secret");
  });

  test("whatsappStatus hides lastQr in a support session even when caller has both permissions", async () => {
    const db = createFakeWhatsappDb([makeConnection({ status: "pairing", last_qr: "qr-secret" })]);
    dbBoundary.client = db.client;
    dbBoundary.deniedPermissions = new Set();

    const result = await (
      whatsappStatus as unknown as (args: unknown) => Promise<WhatsappSettingsStatus>
    )({
      context: {
        userId: "user-1",
        claims: { impersonator: "admin-1" },
        supabase: {
          rpc: vi.fn(async () => ({ data: true, error: null })),
        },
      },
    });

    expect(result.active?.status).toBe("pairing");
    expect(result.active?.lastQr).toBeNull();
  });
});
