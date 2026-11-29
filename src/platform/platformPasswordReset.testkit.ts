import { randomUUID } from "node:crypto";

/**
 * بدائل جدولَي استعادة المنصة ودوالها في الذاكرة، مشتركة بين ملفات اختبار مسار المنصة.
 *
 * The test files mock `@/integrations/supabase/client.server` with
 * `platformFrom` and `platformRpc`, and read or seed `state` directly.
 */

/** صف طلب استعادة المنصة في الذاكرة. */
export interface PlatformRow {
  id: string;
  user_id: string | null;
  identifier_hash: string;
  client_ip: string | null;
  destination_hint: string | null;
  code_hash: string | null;
  expires_at: string | null;
  last_sent_at: string | null;
  sends: number;
  attempts: number;
  locked_at: string | null;
  consumed_at: string | null;
  created_at: string;
}

/** SQLSTATE `guard_password_reset_code` (migration 350) raises on a hash write mid-write. */
const WRITE_IN_FLIGHT_SQLSTATE = "55000";

export const state = {
  admins: [] as Array<{ user_id: string; is_active: boolean }>,
  rows: [] as PlatformRow[],
  held: new Set<string>(),
  /** Live reservation per admin: the attempt id that owns it. */
  inflight: new Map<string, string>(),
  /** Admins whose password write is in flight: a new code hash is refused. */
  writeInFlight: new Set<string>(),
  /** When true every table update fails, to drive the hidden failure paths. */
  failUpdates: false,
  limited: false,
  /** "kind:key" pairs whose slots are spent, as the platform reserve would answer. */
  spentSlots: new Set<string>(),
  /** يُستدعى قبل إصدار تصريح المنصة؛ إن أعاد خطأً يُردّ به بدل إصدار التصريح. */
  beforePermit: null as (() => { code: string; message?: string } | void) | null,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
};

/**
 * يعيد حالة البدائل إلى البداية: مشرف نشط واحد ولا طلبات ولا حجوزات.
 */
export function resetPlatformState(adminId: string): void {
  state.admins = [{ user_id: adminId, is_active: true }];
  state.rows = [];
  state.held = new Set();
  state.inflight = new Map();
  state.writeInFlight = new Set();
  state.failUpdates = false;
  state.limited = false;
  state.spentSlots = new Set();
  state.beforePermit = null;
  state.rpcCalls = [];
}

/**
 * يحاكي `consume_platform_password_reset_code` بقفل بعد 5 محاولات خاطئة،
 * وفترة الانتظار لا تظهر إلا لرمز صحيح، ومحاولة جديدة بمعرّف جديد عند النجاح.
 */
function consume(id: string, codeHash: string) {
  const none = { user_id: null, attempt_id: null };
  const row = state.rows.find((r) => r.id === id);
  if (!row || row.consumed_at || row.locked_at) return [{ status: "invalid", ...none }];
  if (row.user_id && row.code_hash === codeHash) {
    if (state.held.has(row.user_id) || state.inflight.has(row.user_id)) {
      return [{ status: "held", ...none }];
    }
    row.consumed_at = new Date().toISOString();
    const attemptId = randomUUID();
    state.inflight.set(row.user_id, attemptId);
    return [{ status: "ok", user_id: row.user_id, attempt_id: attemptId }];
  }
  row.attempts += 1;
  if (row.attempts >= 5) row.locked_at = new Date().toISOString();
  return [{ status: row.locked_at ? "locked" : "invalid", ...none }];
}

/**
 * يحذف حجز المشرف إن كان لهذه المحاولة وحدها؛ true إن حُذف.
 */
function dropOwn(args: Record<string, unknown>): boolean {
  const userId = args.p_user_id as string;
  if (state.inflight.get(userId) !== args.p_attempt_id) return false;
  state.inflight.delete(userId);
  return true;
}

/**
 * يقرّر خطأ تحديث يرفضه البديل: فشل مفروض، أو بصمة رمز جديدة لمشرف كتابته قيد التنفيذ.
 */
function updateError(update: Partial<PlatformRow>, matched: Array<{ user_id: string | null }>) {
  if (state.failUpdates) return { message: "update refused" };
  const newHash = update.code_hash != null;
  const guarded = matched.some((row) => row.user_id && state.writeInFlight.has(row.user_id));
  return newHash && guarded ? { code: WRITE_IN_FLIGHT_SQLSTATE } : null;
}

/**
 * يبني باني استعلام مبسّطاً لجدولي المنصة.
 */
export function platformFrom(name: string) {
  const filters: Record<string, unknown> = {};
  const source = () =>
    (name === "platform_admins" ? state.admins : state.rows).filter((row) =>
      Object.entries(filters).every(([k, v]) => (row as Record<string, unknown>)[k] === v),
    );
  let pendingUpdate: Partial<PlatformRow> | null = null;
  const chain = {
    select: () => chain,
    eq(key: string, value: unknown) {
      filters[key] = value;
      return chain;
    },
    is(key: string, value: unknown) {
      filters[key] = value;
      return chain;
    },
    maybeSingle: async () => {
      const row = source()[0];
      return { data: row ? { ...row } : null, error: null };
    },
    insert(values: Partial<PlatformRow>) {
      const row: PlatformRow = {
        id: randomUUID(),
        user_id: null,
        identifier_hash: "",
        client_ip: null,
        destination_hint: null,
        code_hash: null,
        expires_at: null,
        last_sent_at: null,
        sends: 0,
        attempts: 0,
        locked_at: null,
        consumed_at: null,
        created_at: new Date().toISOString(),
        ...values,
      };
      state.rows.push(row);
      return { select: () => ({ single: async () => ({ data: { id: row.id }, error: null }) }) };
    },
    update(values: Partial<PlatformRow>) {
      pendingUpdate = values;
      return chain;
    },
    then(resolve: (result: { data: unknown; error: unknown }) => void) {
      // Rows are matched before the update, as Postgres does, so a
      // compare-and-set on `sends` reports the row it actually changed.
      const matched = source();
      const error = pendingUpdate ? updateError(pendingUpdate, matched) : null;
      if (error) {
        resolve({ data: null, error });
        return;
      }
      if (pendingUpdate) for (const row of matched) Object.assign(row, pendingUpdate);
      resolve({ data: matched.map((row) => ({ ...row })), error: null });
    },
  };
  return chain;
}

/**
 * يحاكي دوال المنصة (الحجز، والاستهلاك، والإنهاء، والانتظار) ويسجّل كل نداء بالترتيب.
 */
export async function platformRpc(name: string, args: Record<string, unknown>) {
  state.rpcCalls.push({ name, args });
  if (name === "reserve_platform_password_reset_slot") {
    const spent = state.limited || state.spentSlots.has(`${args.p_kind}:${args.p_account_key}`);
    return { data: spent ? "account_limited" : "allowed", error: null };
  }
  if (name === "consume_platform_password_reset_code") {
    return { data: consume(args.p_id as string, args.p_code_hash as string), error: null };
  }
  if (
    name === "finalize_platform_password_reset" ||
    name === "release_platform_password_reset_inflight"
  ) {
    return { data: dropOwn(args), error: null };
  }
  if (name === "record_platform_password_reset_ambiguous") {
    const owned = dropOwn(args);
    if (owned) state.held.add(args.p_user_id as string);
    return { data: owned, error: null };
  }
  if (name === "issue_platform_password_write_permit") {
    const err = state.beforePermit?.();
    if (err) return { data: null, error: err };
    return {
      data: state.inflight.get(args.p_user_id as string) === args.p_attempt_id,
      error: null,
    };
  }
  // No fake GoTrue write ever spends the permit: owned means unspent.
  if (name === "revoke_platform_password_write_permit") {
    return {
      data: state.inflight.get(args.p_user_id as string) === args.p_attempt_id,
      error: null,
    };
  }
  if (name === "unconsume_platform_password_reset_code") {
    const row = state.rows.find((r) => r.id === args.p_id);
    // Reopened only for the attempt that still owns a live reservation.
    const owned = row?.user_id && state.inflight.get(row.user_id) === args.p_attempt_id;
    if (row && owned) row.consumed_at = null;
    return { data: Boolean(owned), error: null };
  }
  return { data: null, error: null };
}
