/**
 * عدّة اختبار حجز كتابة كلمة المرور لمسار الرابط والتغيير بعد الدخول: دوال SQL للحجز
 * والتصريح والإنهاء والاستهلاك كما تراها شركة واحدة (migrations 348 و350).
 *
 * Split out of `passwordReset.testkit.ts` to keep each kit under the file
 * ceiling. It works on the state object it is handed, so it imports nothing
 * from that kit. The `.testkit.ts` suffix keeps this out of the vitest
 * include glob.
 */

/** ما تحتاجه دوال الحجز الوهمية من حالة العدّة. */
export interface ReservationState {
  profiles: Array<{ id: string; company_id: string; must_change_password: boolean }>;
  tokens: Array<{
    id: string;
    company_id: string;
    user_id: string;
    token_hash: string;
    expires_at: string;
    used_at: string | null;
  }>;
  heldUsers: Set<string>;
  inflight: Map<string, string>;
  finalized: Array<{ userId: string; attemptId: string }>;
  released: Array<{ userId: string; attemptId: string }>;
  calls: string[];
  revokedFor: string[];
  beforePermit: (() => void) | null;
}

/** ردّ RPC وهمي. */
type RpcResult = { data: unknown; error: null };

/**
 * يخبر هل للمستخدم حجز قائم أو فترة انتظار، كما يفعل `password_reset_held`.
 */
function isHeld(state: ReservationState, userId: string): boolean {
  return state.heldUsers.has(userId) || state.inflight.has(userId);
}

/**
 * يبدأ محاولة جديدة بمعرّف جديد ويحجز بها المستخدم، كما يفعل `begin_password_reset_inflight`.
 */
function begin(state: ReservationState, userId: string): string {
  const attemptId = crypto.randomUUID();
  state.inflight.set(userId, attemptId);
  return attemptId;
}

/**
 * يحذف حجز المستخدم إن كان لهذه المحاولة وحدها؛ true إن حُذف.
 */
function dropOwn(state: ReservationState, userId: string, attemptId: string): boolean {
  if (state.inflight.get(userId) !== attemptId) return false;
  state.inflight.delete(userId);
  return true;
}

/**
 * يُغلق روابط المستخدم المفتوحة في الشركة دون حدث، كما يفعل إصدار التصريح.
 */
function closeOpen(state: ReservationState, companyId: string, userId: string): void {
  const now = new Date().toISOString();
  for (const row of state.tokens) {
    if (row.company_id === companyId && row.user_id === userId && !row.used_at) {
      row.expires_at = now;
    }
  }
}

/**
 * يحاكي `consume_password_reset_token`: حالة واحدة، وإبطال كل روابط المستخدم.
 */
function consumeToken(state: ReservationState, companyId: string, tokenHash: string) {
  const none = { user_id: null, token_id: null, attempt_id: null };
  const token = state.tokens.find(
    (row) => row.company_id === companyId && row.token_hash === tokenHash,
  );
  if (!token) return [{ status: "invalid", ...none }];
  if (isHeld(state, token.user_id)) return [{ status: "held", ...none }];
  if (token.used_at) return [{ status: "consumed", ...none }];
  if (token.expires_at <= new Date().toISOString()) return [{ status: "expired", ...none }];
  const now = new Date().toISOString();
  for (const row of state.tokens) {
    if (row.company_id === companyId && row.user_id === token.user_id && !row.used_at) {
      row.used_at = now;
    }
  }
  return [
    {
      status: "ok",
      user_id: token.user_id,
      token_id: token.id,
      attempt_id: begin(state, token.user_id),
    },
  ];
}

/**
 * يحاكي `finalize_password_reset`: إبطال أولاً، ثم تحرير حجز هذه المحاولة وإزالة الوسم عند الطلب.
 */
function finalize(
  state: ReservationState,
  companyId: string,
  args: Record<string, unknown>,
): RpcResult {
  const userId = String(args.p_user_id);
  const attemptId = String(args.p_attempt_id);
  closeOpen(state, companyId, userId);
  state.revokedFor.push(userId);
  if (!dropOwn(state, userId, attemptId)) return { data: false, error: null };
  state.finalized.push({ userId, attemptId });
  if (args.p_clear_must_change === true) {
    const profile = state.profiles.find((row) => row.company_id === companyId && row.id === userId);
    if (profile) profile.must_change_password = false;
  }
  return { data: true, error: null };
}

/**
 * يحاكي دوال الحجز واستهلاك الرابط؛ يعيد undefined لأي دالة أخرى.
 */
export function reservationRpc(
  state: ReservationState,
  companyId: string,
  name: string,
  args: Record<string, unknown>,
): RpcResult | undefined {
  const userId = String(args.p_user_id);
  const attemptId = String(args.p_attempt_id);
  switch (name) {
    case "reserve_password_write":
      state.calls.push(name);
      return { data: isHeld(state, userId) ? null : begin(state, userId), error: null };
    case "issue_password_write_permit": {
      state.calls.push(name);
      state.beforePermit?.();
      const owned = state.inflight.get(userId) === attemptId;
      if (owned) closeOpen(state, companyId, userId);
      return { data: owned, error: null };
    }
    case "finalize_password_reset":
      state.calls.push(name);
      return finalize(state, companyId, args);
    case "release_password_reset_inflight": {
      state.calls.push(name);
      const freed = dropOwn(state, userId, attemptId);
      if (freed) state.released.push({ userId, attemptId });
      return { data: freed, error: null };
    }
    case "record_password_reset_ambiguous": {
      state.calls.push(name);
      const held = dropOwn(state, userId, attemptId);
      if (held) state.heldUsers.add(userId);
      return { data: held, error: null };
    }
    // No fake GoTrue write ever spends the permit: owned means unspent.
    case "revoke_password_write_permit":
      state.calls.push(name);
      return { data: state.inflight.get(userId) === attemptId, error: null };
    case "consume_password_reset_token":
      return { data: consumeToken(state, companyId, String(args.p_token_hash)), error: null };
    case "unconsume_password_reset_token": {
      const token = state.tokens.find(
        (row) => row.company_id === companyId && row.id === args.p_token_id && row.used_at,
      );
      const owned = token ? state.inflight.get(token.user_id) === attemptId : false;
      if (token && owned) token.used_at = null;
      return { data: Boolean(token && owned), error: null };
    }
    default:
      return undefined;
  }
}
