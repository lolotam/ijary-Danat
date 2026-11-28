import { randomUUID } from "node:crypto";

/**
 * عدّة اختبار استعادة كلمة المرور بالرمز: جدول `password_reset_codes` في الذاكرة
 * ودوال SQL الخاصة به، كما يراها عميل شركة واحدة.
 *
 * Only the database is faked. Every read and write is filtered by the company
 * the client was opened for, standing in for RLS, so a request id minted on
 * one company's host is invisible on another's. The RPCs mirror migrations
 * 345 and 348: rate-limit slots, the atomic consume with its 5-attempt lock, the
 * ambiguous hold, and success/unconsume bookkeeping.
 *
 * The `.testkit.ts` suffix keeps this out of the vitest include glob.
 */

/** صف طلب استعادة في الذاكرة. */
export interface CodeRow {
  id: string;
  company_id: string;
  user_id: string | null;
  audience: "staff" | "renter";
  identifier_hash: string;
  client_ip: string | null;
  channel: "email" | "whatsapp" | null;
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

/** صف تدقيق كما يُمرَّر إلى `write_audit`. */
export interface AuditCall {
  company_id: string;
  p_action: string;
  p_entity_id: string;
  p_after: Record<string, unknown>;
  p_result: string;
  p_error_code: string | null;
}

/** نوع خانة حد المعدّل كما تقبله `reserve_password_reset_slot`. */
export type SlotKind = "request" | "send" | "user_send";

/** حالة قاعدة البيانات الوهمية، تُصفَّر قبل كل اختبار. */
export const codeState = {
  rows: [] as CodeRow[],
  audits: [] as AuditCall[],
  /** مفاتيح الحساب التي استُنفدت خاناتها، لكل نوع خانة. */
  limited: new Map<SlotKind, Set<string>>(),
  /** كل حجز طُلب، بنوعه ومفتاحه. */
  reservations: [] as { kind: SlotKind; key: string }[],
  heldUsers: new Set<string>(),
  succeeded: [] as string[],
  unconsumed: [] as string[],
  /** كل تحرير لحجز «قيد التنفيذ»، بالمستخدم والمالك. */
  released: [] as { userId: string; ownerId: string }[],
  openedFor: [] as string[],
};

/**
 * يصفّر حالة قاعدة البيانات الوهمية.
 */
export function resetCodeState(): void {
  codeState.rows = [];
  codeState.audits = [];
  codeState.limited = new Map();
  codeState.reservations = [];
  codeState.heldUsers = new Set();
  codeState.succeeded = [];
  codeState.unconsumed = [];
  codeState.released = [];
  codeState.openedFor = [];
}

/**
 * يستنفد خانات نوع معيّن لمفتاح حساب واحد، أو لكل المفاتيح إن لم يُعطَ مفتاح.
 */
export function exhaustSlots(kind: SlotKind, key = "*"): void {
  const keys = codeState.limited.get(kind) ?? new Set<string>();
  keys.add(key);
  codeState.limited.set(kind, keys);
}

/**
 * يحاكي `reserve_password_reset_slot`: يرفض مفتاحاً مستنفداً ويسجّل كل حجز.
 */
function reserve(kind: SlotKind, key: string): string {
  codeState.reservations.push({ kind, key });
  const keys = codeState.limited.get(kind);
  return keys && (keys.has("*") || keys.has(key)) ? "account_limited" : "allowed";
}

/** عدد المحاولات الخاطئة الذي يقفل الطلب، كما في migration 345. */
const MAX_ATTEMPTS = 5;

type Filters = Record<string, unknown>;

/**
 * يعيد صفوف شركة العميل المطابقة لكل المرشّحات.
 */
function matching(companyId: string, filters: Filters): CodeRow[] {
  return codeState.rows.filter(
    (row) =>
      row.company_id === companyId &&
      Object.entries(filters).every(([key, value]) => row[key as keyof CodeRow] === value),
  );
}

/**
 * يبني باني استعلام للجدول يدعم ما يستخدمه الكود فقط: insert/select/update مع eq وis.
 *
 * An update applies when it is awaited or when `.select()` asks for the
 * touched rows, like PostgREST's `return=representation`: a compare-and-set
 * whose filters no longer match returns no row.
 */
function codesTable(companyId: string) {
  return {
    insert(
      values: Pick<CodeRow, "company_id" | "audience" | "identifier_hash"> & Partial<CodeRow>,
    ) {
      const row: CodeRow = {
        id: randomUUID(),
        user_id: null,
        client_ip: null,
        channel: null,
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
      if (row.company_id !== companyId) {
        return {
          select: () => ({ single: async () => ({ data: null, error: { message: "rls" } }) }),
        };
      }
      codeState.rows.push(row);
      return { select: () => ({ single: async () => ({ data: { id: row.id }, error: null }) }) };
    },
    select() {
      const filters: Filters = {};
      const chain = {
        eq(key: string, value: unknown) {
          filters[key] = value;
          return chain;
        },
        // A copy, as PostgREST returns: later writes must not change what was read.
        maybeSingle: async () => {
          const row = matching(companyId, filters)[0];
          return { data: row ? { ...row } : null, error: null };
        },
      };
      return chain;
    },
    update(values: Partial<CodeRow>) {
      const filters: Filters = {};
      const apply = () => {
        const rows = matching(companyId, filters);
        for (const row of rows) Object.assign(row, values);
        return rows;
      };
      const chain = {
        eq(key: string, value: unknown) {
          filters[key] = value;
          return chain;
        },
        is(key: string, value: null) {
          filters[key] = value;
          return chain;
        },
        select: async () => ({ data: apply().map((row) => ({ id: row.id })), error: null }),
        then(resolve: (result: { error: null }) => void) {
          apply();
          resolve({ error: null });
        },
      };
      return chain;
    },
  };
}

/**
 * يحاكي `consume_password_reset_code`: تحقق ذري مع قفل بعد 5 محاولات خاطئة،
 * وفترة الانتظار لا تظهر إلا لرمز صحيح.
 */
function consume(companyId: string, id: string, codeHash: string) {
  const row = matching(companyId, { id })[0];
  if (!row) return [{ status: "invalid", user_id: null }];
  if (row.consumed_at) return [{ status: "consumed", user_id: null }];
  if (row.locked_at) return [{ status: "locked", user_id: null }];
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return [{ status: "expired", user_id: null }];
  }
  if (row.user_id && row.code_hash && row.code_hash === codeHash) {
    if (codeState.heldUsers.has(row.user_id)) return [{ status: "held", user_id: null }];
    row.consumed_at = new Date().toISOString();
    return [{ status: "ok", user_id: row.user_id }];
  }
  row.attempts += 1;
  if (row.attempts >= MAX_ATTEMPTS) {
    row.locked_at = new Date().toISOString();
    return [{ status: "locked", user_id: null }];
  }
  return [{ status: "invalid", user_id: null }];
}

/**
 * يحاكي دوال SQL التي يستدعيها مسار الرمز.
 */
function rpc(companyId: string, name: string, args: Record<string, unknown>) {
  switch (name) {
    case "reserve_password_reset_slot":
      return { data: reserve(args.p_kind as SlotKind, args.p_account_key as string), error: null };
    case "write_audit":
      codeState.audits.push({ company_id: companyId, ...(args as Omit<AuditCall, "company_id">) });
      return { data: null, error: null };
    case "consume_password_reset_code":
      return {
        data: consume(companyId, args.p_id as string, args.p_code_hash as string),
        error: null,
      };
    case "unconsume_password_reset_code": {
      const row = matching(companyId, { id: args.p_id })[0];
      if (row) row.consumed_at = null;
      codeState.unconsumed.push(args.p_id as string);
      return { data: null, error: null };
    }
    case "release_password_reset_inflight":
      codeState.released.push({
        userId: args.p_user_id as string,
        ownerId: args.p_owner_id as string,
      });
      return { data: null, error: null };
    case "record_password_reset_success":
      codeState.succeeded.push(args.p_user_id as string);
      return { data: null, error: null };
    default:
      return { data: null, error: { message: `unexpected rpc ${name}` } };
  }
}

/**
 * يبني عميل شركة وهمياً يرى صفوف تلك الشركة وحدها.
 */
export function fakeCompanyClient(companyId: string) {
  codeState.openedFor.push(companyId);
  return {
    from(table: string) {
      if (table !== "password_reset_codes") throw new Error(`unexpected table ${table}`);
      return codesTable(companyId);
    },
    rpc: async (name: string, args: Record<string, unknown>) => rpc(companyId, name, args),
  };
}
