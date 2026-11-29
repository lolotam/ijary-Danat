import { beforeEach, describe, expect, test, vi } from "vitest";

import type { WhatsappConnectionRow } from "@/integrations/supabase/database.types";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const EVO_ID = "22222222-2222-4222-8222-222222222222";
const CLOUD_ID = "33333333-3333-4333-8333-333333333333";
const COEX_ID = "44444444-4444-4444-8444-444444444444";

const dbBoundary = vi.hoisted(() => ({
  client: null as unknown,
  deniedPermissions: new Set<string>(),
}));

vi.mock("@tanstack/react-start", () => {
  /**
   * ينشئ دالة خادم وهمية للاختبار تشغّل مُحقّق Zod ومعالج الدالة مباشرة.
   */
  function makeFn() {
    const fn: any = (args?: { data?: unknown; context?: unknown }) =>
      fn._handler({
        data: fn._schema ? fn._schema.parse(args?.data) : args?.data,
        context: args?.context ?? { userId: "user-1" },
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
    if (dbBoundary.deniedPermissions.has(input.code)) {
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

import { whatsappActivate } from "@/fns/whatsappSettings";

/**
 * عميل قاعدة بيانات وهمي يتحقق من قيد الاتصال النشط الواحد ويدعم خطافاً قبل التحديث لمحاكاة السباق.
 */
function createRaceFakeDb(
  initialRows: WhatsappConnectionRow[],
  onBeforeFirstUpdate?: (rows: WhatsappConnectionRow[]) => void,
  onBeforeActivate?: (rows: WhatsappConnectionRow[]) => void,
  shouldFailActivate?: (matched: WhatsappConnectionRow[]) => string | null,
) {
  const rows: WhatsappConnectionRow[] = initialRows.map((r) => ({ ...r }));
  let updateFired = false;

  /**
   * يبني استعلاماً متسلسلاً لجدول `whatsapp_connections`.
   */
  function makeQuery() {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingUpdate: Record<string, unknown> | null = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    /**
     * ينفّذ الاستعلام المتراكم ويعيد الصفوف المطابقة أو خطأ قيد التفرد.
     */
    const execute = (): { data: unknown; error: { message: string } | null } => {
      if (pendingUpdate) {
        if (!updateFired && onBeforeFirstUpdate) {
          updateFired = true;
          onBeforeFirstUpdate(rows);
        }
        const matched = rows.filter((row) =>
          filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
        );
        if (pendingUpdate.is_active === true) {
          onBeforeActivate?.(rows);
          const customError = shouldFailActivate?.(matched);
          if (customError) {
            return {
              data: null,
              error: { message: customError },
            };
          }
          const otherActive = rows.some(
            (r) => r.company_id === COMPANY_ID && r.is_active && !matched.includes(r),
          );
          if (otherActive) {
            return {
              data: null,
              error: {
                message:
                  'duplicate key value violates unique constraint "whatsapp_connections_one_active_per_company"',
              },
            };
          }
        }
        for (const row of matched) Object.assign(row, pendingUpdate);
        return {
          data: wantSingle || wantMaybeSingle ? (matched[0] ?? null) : matched,
          error: null,
        };
      }

      const matched = rows.filter((row) =>
        filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
      );
      return {
        data: wantSingle || wantMaybeSingle ? (matched[0] ?? null) : matched,
        error: null,
      };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      update: (values: Record<string, unknown>) => {
        pendingUpdate = values;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push((row) => row[col] !== val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      single: () => {
        wantSingle = true;
        return Promise.resolve(execute());
      },
      maybeSingle: () => {
        wantMaybeSingle = true;
        return Promise.resolve(execute());
      },
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(execute()).then(resolve, reject),
    };
    return builder;
  }

  return {
    rows,
    client: {
      from: () => makeQuery(),
    },
  };
}

/**
 * ينشئ صف اتصال واتساب افتراضي للاختبارات.
 */
function makeConnection(overrides: Partial<WhatsappConnectionRow> = {}): WhatsappConnectionRow {
  return {
    id: EVO_ID,
    company_id: COMPANY_ID,
    method: "evolution_qr",
    is_active: false,
    status: "connected",
    connected_number: null,
    instance_name: null,
    phone_number_id: null,
    waba_id: null,
    last_qr: null,
    last_seen_at: "2026-11-27T11:30:00.000Z",
    last_error: null,
    disconnect_alert_armed: false,
    disconnected_at: null,
    connected_at: null,
    created_at: "2026-11-27T10:00:00.000Z",
    updated_at: "2026-11-27T11:30:00.000Z",
    ...overrides,
  };
}

describe("whatsappSettings D1 check-then-deactivate race", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbBoundary.deniedPermissions = new Set(["users.update"]);
  });

  test("refuses activation and keeps evolution_qr active when Evolution becomes active between check and write", async () => {
    const coexRow = makeConnection({ id: COEX_ID, method: "cloud_coexistence", is_active: true });
    const cloudRow = makeConnection({ id: CLOUD_ID, method: "cloud_api", is_active: false });
    const evoRow = makeConnection({
      id: EVO_ID,
      method: "evolution_qr",
      is_active: false,
      instance_name: `ijary-${COMPANY_ID.replace(/-/g, "")}`,
    });

    // Simulate an admin activating evolution_qr after assertCanReplaceActiveMethod
    // read cloud_coexistence as active, right before activateConnectionRow writes.
    const db = createRaceFakeDb([coexRow, cloudRow, evoRow], (rows) => {
      for (const row of rows) {
        row.is_active = row.method === "evolution_qr";
      }
    });
    dbBoundary.client = db.client;

    await expect(whatsappActivate({ data: { method: "cloud_api" } })).rejects.toThrow(
      "WHATSAPP_ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
    );

    expect(db.rows.find((r) => r.method === "evolution_qr")?.is_active).toBe(true);
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(false);
  });

  test("maps concurrent one-active index violation to conflict error without raw DB text when mayReplaceEvolution is true", async () => {
    dbBoundary.deniedPermissions = new Set();

    const evoRow = makeConnection({
      id: EVO_ID,
      method: "evolution_qr",
      is_active: true,
      instance_name: `ijary-${COMPANY_ID.replace(/-/g, "")}`,
    });
    const cloudRow = makeConnection({ id: CLOUD_ID, method: "cloud_api", is_active: false });
    const coexRow = makeConnection({ id: COEX_ID, method: "cloud_coexistence", is_active: false });

    // Simulate another request activating cloud_coexistence after deactivate
    // cleared evolution_qr, right before activateConnectionRow activates cloud_api.
    const db = createRaceFakeDb([evoRow, cloudRow, coexRow], undefined, (rows) => {
      for (const row of rows) {
        row.is_active = row.method === "cloud_coexistence";
      }
    });
    dbBoundary.client = db.client;

    let caught: unknown;
    try {
      await whatsappActivate({ data: { method: "cloud_api" } });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toBe(
      "WHATSAPP_ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
    );
    expect(message).not.toContain("duplicate key");
    expect(message).not.toContain("whatsapp_connections_one_active_per_company");
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(false);
    expect(db.rows.find((r) => r.method === "cloud_coexistence")?.is_active).toBe(true);
  });

  test("restores the previously active cloud_coexistence row when activation fails on the unique index", async () => {
    dbBoundary.deniedPermissions = new Set();

    const coexRow = makeConnection({ id: COEX_ID, method: "cloud_coexistence", is_active: true });
    const cloudRow = makeConnection({ id: CLOUD_ID, method: "cloud_api", is_active: false });

    const db = createRaceFakeDb([coexRow, cloudRow], undefined, undefined, (matched) =>
      matched.some((r) => r.id === CLOUD_ID)
        ? 'duplicate key value violates unique constraint "whatsapp_connections_one_active_per_company"'
        : null,
    );
    dbBoundary.client = db.client;

    await expect(whatsappActivate({ data: { method: "cloud_api" } })).rejects.toThrow(
      "WHATSAPP_ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
    );

    expect(db.rows.find((r) => r.method === "cloud_coexistence")?.is_active).toBe(true);
    expect(db.rows.find((r) => r.method === "cloud_api")?.is_active).toBe(false);
  });

  test("still rejects with the original mapped message when activation fails and restore also returns an error", async () => {
    dbBoundary.deniedPermissions = new Set();

    const coexRow = makeConnection({ id: COEX_ID, method: "cloud_coexistence", is_active: true });
    const cloudRow = makeConnection({ id: CLOUD_ID, method: "cloud_api", is_active: false });

    const db = createRaceFakeDb([coexRow, cloudRow], undefined, undefined, (matched) => {
      if (matched.some((r) => r.id === CLOUD_ID)) {
        return 'duplicate key value violates unique constraint "whatsapp_connections_one_active_per_company"';
      }
      if (matched.some((r) => r.id === COEX_ID)) {
        return "connection lost during restore";
      }
      return null;
    });
    dbBoundary.client = db.client;

    await expect(whatsappActivate({ data: { method: "cloud_api" } })).rejects.toThrow(
      "WHATSAPP_ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
    );
  });
});
