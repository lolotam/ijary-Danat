import type { FloorClock } from "@/auth/passwordResetCode.server";
import { randomUUID } from "node:crypto";

/**
 * عدّة اختبار استعادة كلمة المرور بالرمز: جدول `password_reset_codes` في الذاكرة
 * ودوال SQL الخاصة به، كما يراها عميل شركة واحدة.
 *
 * Only the database is faked. Every read and write is filtered by the company
 * the client was opened for, standing in for RLS, so a request id minted on
 * one company's host is invisible on another's. The RPCs mirror migrations
 * 345 and 348: rate-limit slots, the atomic consume with its 5-attempt lock
 * and lockout audit, the per-attempt reservation (late permit, finalize,
 * release, hold), the attempt-bound unconsume and the WhatsApp quota.
 *
 * The `.testkit.ts` suffix keeps this out of the vitest include glob.
 */

/**
 * يبني ساعة لا يمضي فيها وقت، فيكون كل انتظار هو الحدّ الأدنى كاملاً، ويبلّغ كل انتظار.
 */
export function frozenClock(onSleep: (ms: number) => void): FloorClock {
  return {
    now: () => 0,
    sleep: async (ms) => {
      onSleep(ms);
    },
  };
}

/** شركة الاختبار التي يُطلب منها الرمز. */
export const COMPANY = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "danat",
  status: "active" as const,
  host: "danat.localhost",
};
/** شركة ثانية لا يجوز أن يعمل فيها رمز الأولى. */
export const OTHER_COMPANY = {
  ...COMPANY,
  id: "22222222-2222-4222-8222-222222222222",
  slug: "other",
};
/** الشهر الذي يعيده حجز حصة واتساب الوهمي، كي يُثبت الاختبار أن الاسترداد يسمّيه. */
export const WHATSAPP_QUOTA_MONTH = "2026-10-01";
/** المستخدم الحقيقي خلف المعرّف "owner". */
export const USER_ID = "33333333-3333-4333-8333-333333333333";
/** الحساب الذي تعيده قراءة المعرّف "owner". */
export const ACCOUNT = {
  id: USER_ID,
  email: "owner@danat.com",
  phone: "51234567",
  locale: "ar" as const,
};
/** قناتا البريد وواتساب متاحتان معاً. */
export const BOTH_CHANNELS = {
  email: true,
  whatsapp: { provider: "evolution_api", instanceName: "i1" },
};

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
  /** حجز «قيد التنفيذ» القائم لكل مستخدم: معرّف المحاولة التي تملكه. */
  inflight: new Map<string, string>(),
  /** كل إنهاء ناجح (إبطال ثم تحرير)، بالمستخدم والمحاولة. */
  finalized: [] as { userId: string; attemptId: string }[],
  unconsumed: [] as string[],
  /** كل تحرير لحجز «قيد التنفيذ»، بالمستخدم والمحاولة. */
  released: [] as { userId: string; attemptId: string }[],
  openedFor: [] as string[],
  /** حين يكون true يفشل كل تحديث للجدول، لاختبار مسارات الفشل المخفية. */
  failUpdates: false,
  /** كل تصريح كتابة صدر، بالمستخدم والمحاولة. */
  permits: [] as { userId: string; attemptId: string }[],
  /** حين يكون false تكون حصة واتساب الشهرية منتهية. */
  whatsappQuota: true,
  /** رسائل واتساب المحجوزة من الحصة بعد الاسترداد. */
  whatsappReserved: 0,
  /** الشهر الذي يسمّيه كل استرداد لحصة واتساب. */
  whatsappRefundMonths: [] as string[],
  /** مستخدمون لهم كتابة كلمة مرور قيد التنفيذ: كتابة بصمة رمز لهم تُرفض بـ 55000. */
  writeInFlightUsers: new Set<string>(),
  /** يُستدعى قبل إصدار التصريح، ليحاكي الاختبار انتهاء الحجز أو الاستيلاء عليه. */
  beforePermit: null as (() => void) | null,
  /** قيمة `p_clear_must_change` في كل إنهاء. */
  clearFlags: [] as boolean[],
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
  codeState.inflight = new Map();
  codeState.finalized = [];
  codeState.unconsumed = [];
  codeState.released = [];
  codeState.openedFor = [];
  codeState.failUpdates = false;
  codeState.permits = [];
  codeState.whatsappQuota = true;
  codeState.whatsappReserved = 0;
  codeState.whatsappRefundMonths = [];
  codeState.writeInFlightUsers = new Set();
  codeState.beforePermit = null;
  codeState.clearFlags = [];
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
        select: async () => {
          if (codeState.failUpdates) return { data: null, error: { message: "update refused" } };
          // The send guard of migration 350: a new hash for a user whose write is in flight.
          const guarded = matching(companyId, filters).some(
            (row) =>
              values.code_hash && row.user_id && codeState.writeInFlightUsers.has(row.user_id),
          );
          if (guarded) {
            return {
              data: null,
              error: { code: "55000", message: "PASSWORD_RESET_WRITE_IN_FLIGHT" },
            };
          }
          return { data: apply().map((row) => ({ id: row.id })), error: null };
        },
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
 * يحاكي `consume_password_reset_code`: تحقق ذري مع قفل بعد 5 محاولات خاطئة يُدقَّق داخل SQL،
 * وفترة الانتظار لا تظهر إلا لرمز صحيح، ومحاولة جديدة بمعرّف جديد عند النجاح.
 */
function consume(companyId: string, id: string, codeHash: string, clientIp: string | null) {
  const none = { user_id: null, attempt_id: null };
  const row = matching(companyId, { id })[0];
  if (!row) return [{ status: "invalid", ...none }];
  if (row.consumed_at) return [{ status: "consumed", ...none }];
  if (row.locked_at) return [{ status: "locked", ...none }];
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return [{ status: "expired", ...none }];
  }
  if (row.user_id && row.code_hash && row.code_hash === codeHash) {
    if (codeState.heldUsers.has(row.user_id) || codeState.inflight.has(row.user_id)) {
      return [{ status: "held", ...none }];
    }
    row.consumed_at = new Date().toISOString();
    const attemptId = randomUUID();
    codeState.inflight.set(row.user_id, attemptId);
    return [{ status: "ok", user_id: row.user_id, attempt_id: attemptId }];
  }
  row.attempts += 1;
  if (row.attempts >= MAX_ATTEMPTS) {
    row.locked_at = new Date().toISOString();
    if (row.user_id) {
      codeState.audits.push({
        company_id: companyId,
        p_action: "auth.password_reset.lockout",
        p_entity_id: row.user_id,
        p_after: { client_ip: clientIp },
        p_result: "success",
        p_error_code: null,
      });
    }
    return [{ status: "locked", ...none }];
  }
  return [{ status: "invalid", ...none }];
}

/**
 * يحذف حجز المستخدم إن كان لهذه المحاولة وحدها؛ true إن حُذف.
 */
function dropOwn(userId: string, attemptId: string): boolean {
  if (codeState.inflight.get(userId) !== attemptId) return false;
  codeState.inflight.delete(userId);
  return true;
}

/**
 * يحاكي دوال SQL التي يستدعيها مسار الرمز.
 */
function rpc(companyId: string, name: string, args: Record<string, unknown>) {
  const userId = args.p_user_id as string;
  const attemptId = args.p_attempt_id as string;
  switch (name) {
    case "reserve_password_reset_slot":
      return { data: reserve(args.p_kind as SlotKind, args.p_account_key as string), error: null };
    case "write_audit":
      codeState.audits.push({ company_id: companyId, ...(args as Omit<AuditCall, "company_id">) });
      return { data: null, error: null };
    case "consume_password_reset_code":
      return {
        data: consume(
          companyId,
          args.p_id as string,
          args.p_code_hash as string,
          (args.p_client_ip as string | null) ?? null,
        ),
        error: null,
      };
    case "unconsume_password_reset_code": {
      const row = matching(companyId, { id: args.p_id })[0];
      const owner = row?.user_id ? codeState.inflight.get(row.user_id) : undefined;
      if (!row || owner !== attemptId) return { data: false, error: null };
      row.consumed_at = null;
      codeState.unconsumed.push(args.p_id as string);
      return { data: true, error: null };
    }
    case "issue_password_write_permit": {
      codeState.beforePermit?.();
      const owned = codeState.inflight.get(userId) === attemptId;
      if (owned) codeState.permits.push({ userId, attemptId });
      return { data: owned, error: null };
    }
    case "reserve_reset_whatsapp_quota":
      if (!codeState.whatsappQuota) return { data: null, error: null };
      codeState.whatsappReserved += 1;
      return { data: WHATSAPP_QUOTA_MONTH, error: null };
    case "refund_whatsapp_quota":
      codeState.whatsappReserved = Math.max(codeState.whatsappReserved - 1, 0);
      codeState.whatsappRefundMonths.push(args.p_month as string);
      return { data: null, error: null };
    case "finalize_password_reset": {
      codeState.clearFlags.push(args.p_clear_must_change === true);
      const owned = dropOwn(userId, attemptId);
      if (owned) codeState.finalized.push({ userId, attemptId });
      return { data: owned, error: null };
    }
    case "release_password_reset_inflight": {
      const owned = dropOwn(userId, attemptId);
      if (owned) codeState.released.push({ userId, attemptId });
      return { data: owned, error: null };
    }
    case "record_password_reset_ambiguous": {
      const owned = dropOwn(userId, attemptId);
      if (owned) codeState.heldUsers.add(userId);
      return { data: owned, error: null };
    }
    // No fake GoTrue write ever spends the permit: owned means unspent.
    case "revoke_password_write_permit":
      return { data: codeState.inflight.get(userId) === attemptId, error: null };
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
    rpc: async (name: string, args: Record<string, unknown> = {}) => rpc(companyId, name, args),
  };
}
