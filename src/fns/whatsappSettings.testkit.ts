import type { WhatsappConnectionRow } from "@/integrations/supabase/database.types";

export const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
export const EVO_ID = "22222222-2222-4222-8222-222222222222";
export const CLOUD_ID = "33333333-3333-4333-8333-333333333333";
export const TEST_MASTER_KEY = Buffer.alloc(32, 8).toString("base64");

/**
 * عميل قاعدة بيانات وهمي في الذاكرة يتحقق من قيد الاتصال النشط الواحد لكل شركة.
 */
export function createFakeWhatsappDb(initialRows: WhatsappConnectionRow[] = []) {
  const rows: WhatsappConnectionRow[] = initialRows.map((r) => ({ ...r }));
  const secrets: Array<Record<string, unknown>> = [];

  /**
   * ينشئ بانياً متسلسلاً لاستعلامات جدول محدد في الذاكرة.
   */
  function makeQuery(table: "whatsapp_connections" | "company_secrets") {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpdate: Record<string, unknown> | null = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const execute = (): { data: unknown; error: { message: string } | null } => {
      if (table === "company_secrets") {
        if (pendingInsert) {
          secrets.push(pendingInsert);
          return { data: null, error: null };
        }
        return { data: wantMaybeSingle || wantSingle ? null : [], error: null };
      }

      if (pendingInsert) {
        const now = "2026-11-27T12:00:00.000Z";
        const row: WhatsappConnectionRow = {
          id: EVO_ID,
          company_id: pendingInsert.company_id as string,
          method: pendingInsert.method as WhatsappConnectionRow["method"],
          is_active: (pendingInsert.is_active as boolean) ?? false,
          status: (pendingInsert.status as WhatsappConnectionRow["status"]) ?? "disconnected",
          connected_number: null,
          instance_name: (pendingInsert.instance_name as string | null) ?? null,
          phone_number_id: null,
          waba_id: null,
          last_qr: null,
          last_seen_at: null,
          last_error: null,
          disconnect_alert_armed: false,
          disconnected_at: null,
          connected_at: null,
          created_at: now,
          updated_at: now,
        };
        rows.push(row);
        return { data: wantSingle || wantMaybeSingle ? row : [row], error: null };
      }

      const matched = rows.filter((row) =>
        filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
      );

      if (pendingUpdate) {
        for (const row of matched) Object.assign(row, pendingUpdate);
        return {
          data: wantSingle || wantMaybeSingle ? (matched[0] ?? null) : matched,
          error: null,
        };
      }

      return {
        data: wantSingle || wantMaybeSingle ? (matched[0] ?? null) : matched,
        error: null,
      };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      insert: (values: Record<string, unknown>) => {
        pendingInsert = values;
        return builder;
      },
      update: (values: Record<string, unknown>) => {
        pendingUpdate = values;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      },
      order: () => builder,
      limit: () => builder,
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
    secrets,
    client: {
      from: (table: "whatsapp_connections" | "company_secrets") => makeQuery(table),
      rpc: (fnName: string, args: Record<string, unknown>) => {
        const executeRpc = (): { data: unknown; error: { message: string } | null } => {
          if (fnName !== "switch_active_whatsapp_connection") {
            return { data: null, error: { message: `Unexpected RPC: ${fnName}` } };
          }
          const target = rows.find((r) => r.id === args._connection_id);
          if (!target) {
            return { data: null, error: { message: "WHATSAPP_CONNECTION_NOT_FOUND" } };
          }
          const blockingEvo =
            !args._may_replace_evolution &&
            rows.some(
              (r) =>
                r.company_id === target.company_id &&
                r.is_active &&
                r.method === "evolution_qr" &&
                r.id !== target.id,
            );
          if (blockingEvo) {
            return {
              data: null,
              error: { message: "WHATSAPP_ACTIVE_METHOD_CHANGED: evolution_qr active" },
            };
          }
          for (const row of rows) {
            if (row.company_id === target.company_id && row.id !== target.id) {
              row.is_active = false;
            }
          }
          target.is_active = true;
          return { data: target, error: null };
        };

        return {
          single: () => Promise.resolve(executeRpc()),
          then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
            Promise.resolve(executeRpc()).then(resolve, reject),
        };
      },
    },
  };
}

/**
 * ينشئ صف اتصال واتساب افتراضي للاختبارات مع السماح بتجاوز الحقول المطلوبة.
 */
export function makeConnection(
  overrides: Partial<WhatsappConnectionRow> = {},
): WhatsappConnectionRow {
  return {
    id: EVO_ID,
    company_id: COMPANY_ID,
    method: "evolution_qr",
    is_active: true,
    status: "disconnected",
    connected_number: null,
    instance_name: `ijary-${COMPANY_ID.replace(/-/g, "")}`,
    phone_number_id: null,
    waba_id: null,
    last_qr: "secret-qr-payload",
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

/**
 * يبني استجابة JSON وهمية لاعتراض نداءات `fetch` في الاختبارات.
 */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
