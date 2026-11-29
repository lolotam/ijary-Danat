import { updatePasswordWithOutcome } from "@/auth/passwordUpdateOutcome.server";
import { PASSWORD_WRITE_BUSY } from "@/auth/passwordWriteCodes";

export { PASSWORD_WRITE_BUSY };

/**
 * كتابة كلمة مرور واحدة تحت حجز «قيد التنفيذ» وتصريح الكتابة (D7): الترتيب نفسه لكل
 * كاتب، استعادةً كانت أو تغييراً بعد الدخول أو تعييناً من الموظف أو مشرف المنصة.
 *
 * The reservation (and its write permit, which the `auth.users` guard of
 * migration 350 consumes) is taken before this runs: by a consume RPC or by
 * `reserve_password_write` / `reserve_platform_password_write`. What follows
 * the GoTrue call is fixed here so no caller can reorder it:
 *   - accepted: finalize FIRST (revoke every open reset credential, log the
 *     'reset' event, release only this attempt's reservation, one RPC); the
 *     caller's session sign-out and flag clear come after and can no longer
 *     skip revocation;
 *   - definitively refused: the caller's compensation (reopen the code or
 *     link), then release;
 *   - ambiguous: persist the owner-checked hold BEFORE any audit I/O, so a
 *     slow audit write can never delay it.
 */

/** رمز السجل حين يفشل الإنهاء بعد قبول كلمة المرور (إبطال الروابط والرموز المفتوحة). */
export const CREDENTIAL_REVOKE_FAILED = "CREDENTIAL_REVOKE_FAILED";

/** خطأ يُرمى حين يرفض الحجز كتابةً لأن كتابة أخرى للمستخدم ما زالت قائمة. */
export class PasswordWriteBusyError extends Error {
  constructor() {
    super(PASSWORD_WRITE_BUSY);
    this.name = "PasswordWriteBusyError";
  }
}

/** عمليات الحجز الثلاث بعد استدعاء GoTrue، مربوطة بمستخدم ومحاولة واحدة. */
export interface PasswordWriteStore {
  /** يُبطل بيانات الاستعادة المفتوحة ثم يحرّر حجز هذه المحاولة؛ يرمي عند الفشل. */
  finalize: () => Promise<void>;
  /** يحرّر حجز هذه المحاولة وحدها؛ يرمي عند الفشل. */
  release: () => Promise<void>;
  /** يحوّل حجز هذه المحاولة إلى فترة الانتظار إن كان ما زال لها؛ يرمي عند الفشل. */
  hold: () => Promise<void>;
}

/** نتيجة الكتابة بعد تنفيذ الخطوات اللاحقة. */
export type PasswordWriteResult =
  | { kind: "ok"; revokeFailed: boolean }
  | { kind: "rejected"; message: string }
  | { kind: "ambiguous" };

/** شكل ردّ استدعاء GoTrue الإداري. */
interface AuthLikeResult {
  error: { message?: string; status?: number } | null;
}

/**
 * يسجّل فشل خطوة لاحقة برمز ثابت فقط، دون نص المزوّد أو قاعدة البيانات.
 */
function logStepFailure(scope: string, code: string): void {
  console.error(`[${scope}] ${code}`);
}

/**
 * يشغّل خطوة لاحقة ويسجّل فشلها برمز ثابت بدل رميه.
 *
 * Steps after the GoTrue call must never undo the answer the person gets,
 * so a failure is reported, not thrown; the caller learns of it from the
 * returned flag.
 */
async function runStep(scope: string, failureCode: string, step: () => Promise<void>) {
  try {
    await step();
    return true;
  } catch {
    logStepFailure(scope, failureCode);
    return false;
  }
}

/**
 * يستدعي GoTrue لكتابة كلمة المرور ثم ينفّذ الخطوات اللاحقة بترتيب D7 حسب النتيجة.
 *
 * Never throws for a step after the GoTrue call: each failure is logged with
 * a fixed code. A definitive refusal keeps GoTrue's message (password policy
 * text the signed-in screens already show); nothing else is passed on. A
 * failed finalize is reported as `revokeFailed`, so the caller audits the
 * change with `cleanup_failed`; the reservation then expires on its own and
 * the permit is already used.
 */
export async function writePasswordUnderReservation(
  store: PasswordWriteStore,
  run: () => Promise<AuthLikeResult>,
  options: { scope: string; onRejected?: () => Promise<void> },
): Promise<PasswordWriteResult> {
  const { scope, onRejected } = options;
  const outcome = await updatePasswordWithOutcome(run);
  if (outcome.kind === "ambiguous") {
    await runStep(scope, "PASSWORD_HOLD_FAILED", store.hold);
    logStepFailure(scope, "PASSWORD_UPDATE_AMBIGUOUS");
    return { kind: "ambiguous" };
  }
  if (outcome.kind === "rejected") {
    if (onRejected) await runStep(scope, "CREDENTIAL_RESTORE_FAILED", onRejected);
    await runStep(scope, "RESERVATION_RELEASE_FAILED", store.release);
    return { kind: "rejected", message: outcome.message };
  }
  const finalized = await runStep(scope, CREDENTIAL_REVOKE_FAILED, store.finalize);
  return { kind: "ok", revokeFailed: !finalized };
}
