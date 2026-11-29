import { vi } from "vitest";

import type { WhatsappConnectionRow } from "@/integrations/supabase/database.types";

export const MASTER_KEY_B64 = Buffer.alloc(32, 9).toString("base64");
export const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_COMPANY_ID = "99999999-9999-4999-8999-999999999999";
export const CONNECTION_ID = "22222222-2222-4222-8222-222222222222";
export const OTHER_CONNECTION_ID = "33333333-3333-4333-8333-333333333333";
export const PHONE_NUMBER_ID = "109876543210";
export const WABA_ID = "987654321098";

export interface FakeSecretRow {
  company_id: string;
  owner_kind: string;
  owner_id: string;
  name: string;
  ciphertext: string;
  iv: string;
  auth_tag: string;
  key_version: number;
  last4: string;
  version: number;
}

/**
 * يبني عميل Supabase وهمياً في الذاكرة لجدولي `whatsapp_connections` و`company_secrets`.
 */
export function createFakeDb(options?: {
  initialConnections?: WhatsappConnectionRow[];
  simulatePhoneInUseConstraint?: boolean;
}) {
  const connections: WhatsappConnectionRow[] = (options?.initialConnections ?? []).map((row) => ({
    ...row,
  }));
  const secrets: FakeSecretRow[] = [];

  /**
   * ينشئ بانياً متسلسلاً لاستعلامات جدول محدد في الذاكرة.
   */
  function makeBuilder(table: "whatsapp_connections" | "company_secrets") {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpdate: Record<string, unknown> | null = null;
    let wantSingle = false;
    let wantMaybeSingle = false;
    let orderDesc = false;
    let limitCount: number | null = null;

    const execute = (): { data: unknown; error: { message: string; code?: string } | null } => {
      if (table === "company_secrets") {
        if (pendingInsert) {
          const row = pendingInsert as unknown as FakeSecretRow;
          secrets.push(row);
          return { data: wantSingle || wantMaybeSingle ? row : [row], error: null };
        }
        let matched = secrets.filter((row) =>
          filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
        );
        if (orderDesc) {
          matched = [...matched].sort((a, b) => b.version - a.version);
        }
        if (limitCount !== null) {
          matched = matched.slice(0, limitCount);
        }
        return {
          data: wantSingle || wantMaybeSingle ? (matched[0] ?? null) : matched,
          error: null,
        };
      }

      if (pendingInsert) {
        if (options?.simulatePhoneInUseConstraint && pendingInsert.is_active === true) {
          return {
            data: null,
            error: {
              code: "23505",
              message:
                'duplicate key value violates unique constraint "whatsapp_connections_active_phone_number_id_uidx"',
            },
          };
        }
        const now = "2026-11-28T00:00:00.000Z";
        const row: WhatsappConnectionRow = {
          id: CONNECTION_ID,
          company_id: pendingInsert.company_id as string,
          method: pendingInsert.method as WhatsappConnectionRow["method"],
          is_active: (pendingInsert.is_active as boolean) ?? false,
          status: (pendingInsert.status as WhatsappConnectionRow["status"]) ?? "disconnected",
          connected_number: (pendingInsert.connected_number as string | null) ?? null,
          instance_name: (pendingInsert.instance_name as string | null) ?? null,
          phone_number_id: (pendingInsert.phone_number_id as string | null) ?? null,
          waba_id: (pendingInsert.waba_id as string | null) ?? null,
          last_qr: null,
          last_seen_at: null,
          last_error: (pendingInsert.last_error as string | null) ?? null,
          disconnect_alert_armed: false,
          disconnected_at: null,
          connected_at: (pendingInsert.connected_at as string | null) ?? null,
          created_at: now,
          updated_at: now,
        };
        connections.push(row);
        return { data: wantSingle || wantMaybeSingle ? row : [row], error: null };
      }

      const matched = connections.filter((row) =>
        filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
      );

      if (pendingUpdate) {
        if (
          options?.simulatePhoneInUseConstraint &&
          pendingUpdate.is_active === true &&
          matched.some((r) => r.phone_number_id === PHONE_NUMBER_ID)
        ) {
          return {
            data: null,
            error: {
              code: "23505",
              message:
                'duplicate key value violates unique constraint "whatsapp_connections_active_phone_number_id_uidx"',
            },
          };
        }
        if (pendingUpdate.is_active === true) {
          const otherActive = connections.some(
            (r) =>
              matched.some((m) => m.company_id === r.company_id) &&
              r.is_active &&
              !matched.includes(r),
          );
          if (otherActive) {
            return {
              data: null,
              error: {
                code: "23505",
                message:
                  'duplicate key value violates unique constraint "whatsapp_connections_one_active_per_company"',
              },
            };
          }
        }
        for (const row of matched) {
          Object.assign(row, pendingUpdate);
        }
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
      neq: (col: string, val: unknown) => {
        filters.push((row) => row[col] !== val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      order: (_col: string, opts?: { ascending?: boolean }) => {
        orderDesc = opts?.ascending === false;
        return builder;
      },
      limit: (count: number) => {
        limitCount = count;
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
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(execute()).then(onFulfilled, onRejected),
    };

    return builder;
  }

  return {
    connections,
    secrets,
    from: vi.fn((table: "whatsapp_connections" | "company_secrets") => makeBuilder(table)),
    rpc: vi.fn((fnName: string, args: Record<string, unknown>) => {
      const executeRpc = (): {
        data: unknown;
        error: { message: string; code?: string } | null;
      } => {
        if (fnName !== "switch_active_whatsapp_connection") {
          return { data: null, error: { message: `Unexpected RPC: ${fnName}` } };
        }
        const connectionId = args._connection_id as string;
        const mayReplaceEvolution = Boolean(args._may_replace_evolution);
        const target = connections.find((c) => c.id === connectionId);
        if (!target) {
          return { data: null, error: { message: "WHATSAPP_CONNECTION_NOT_FOUND" } };
        }
        if (options?.simulatePhoneInUseConstraint && target.phone_number_id === PHONE_NUMBER_ID) {
          return {
            data: null,
            error: {
              code: "23505",
              message:
                'duplicate key value violates unique constraint "whatsapp_connections_active_phone_number_id_uidx"',
            },
          };
        }
        const blockingEvo =
          !mayReplaceEvolution &&
          connections.some(
            (c) =>
              c.company_id === target.company_id &&
              c.is_active &&
              c.method === "evolution_qr" &&
              c.id !== target.id,
          );
        if (blockingEvo) {
          return {
            data: null,
            error: {
              message:
                "WHATSAPP_ACTIVE_METHOD_CHANGED: active evolution_qr connection cannot be replaced without permission",
            },
          };
        }
        for (const c of connections) {
          if (c.company_id === target.company_id && c.id !== target.id) {
            c.is_active = false;
          }
        }
        target.is_active = true;
        return { data: target, error: null };
      };

      const rpcBuilder = {
        single: () => Promise.resolve(executeRpc()),
        then: (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve(executeRpc()).then(onFulfilled, onRejected),
      };
      return rpcBuilder;
    }),
  };
}

/**
 * ينشئ صف اتصال `evolution_qr` نشط افتراضي لاختبارات استبدال الطريقة النشطة.
 */
export function makeActiveEvolutionRow(): WhatsappConnectionRow {
  return {
    id: OTHER_CONNECTION_ID,
    company_id: COMPANY_ID,
    method: "evolution_qr",
    is_active: true,
    status: "connected",
    connected_number: "96550000001",
    instance_name: "ijary-old",
    phone_number_id: null,
    waba_id: null,
    last_qr: null,
    last_seen_at: null,
    last_error: null,
    disconnect_alert_armed: false,
    disconnected_at: null,
    connected_at: "2026-11-01T00:00:00.000Z",
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
  };
}
