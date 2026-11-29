import { updatePasswordWithOutcome } from "@/auth/passwordUpdateOutcome.server";
import { PASSWORD_WRITE_BUSY } from "@/auth/passwordWriteCodes";

export { PASSWORD_WRITE_BUSY };

/**
 * كتابة كلمة مرور واحدة تحت حجز «قيد التنفيذ» وتصريح الكتابة (D7): الترتيب نفسه لكل
 * كاتب، استعادةً كانت أو تغييراً بعد الدخول أو تعييناً من الموظف أو مشرف المنصة.
 *
 * The reservation is taken before this runs: by a consume RPC or by
 * `reserve_password_write` / `reserve_platform_password_write`. What follows
 * is fixed here so no caller can reorder it:
 *   - permit: issued last, right before the GoTrue call, and only while this
 *     attempt still owns a live reservation (migration 350); issuing it also
 *     closes the user's open reset links and codes. The `auth.users` guard of
 *     migration 351 consumes it. A refused permit writes nothing;
 *   - accepted: finalize FIRST (log the 'reset' event, release only this
 *     attempt's reservation and, while it is still its own, close the open
 *     credentials and, for a recovery, clear the forced-change flag, one
 *     RPC); the caller's session sign-out comes after and can no longer skip
 *     revocation;
 *   - definitively refused: the caller's compensation (reopen the code or
 *     link), then release;
 *   - ambiguous: persist the owner-checked hold BEFORE any audit I/O, so a
 *     slow audit write can never delay it, then, only when the hold was
 *     accepted, sweep the user's sessions (best effort), since the password
 *     may have changed.
 */

/** رمز السجل حين يفشل الإنهاء بعد قبول كلمة المرور (إبطال الروابط والرموز المفتوحة). */
export const CREDENTIAL_REVOKE_FAILED = "CREDENTIAL_REVOKE_FAILED";

/** رمز السجل حين يبقى وسم التغيير الإجباري لأن الإنهاء وجد الحجز منتهياً. */
export const FORCED_CHANGE_FLAG_KEPT = "FORCED_CHANGE_FLAG_KEPT";

/** رمز الخطأ الثابت حين يتعذّر إصدار تصريح الكتابة لخطأ في قاعدة البيانات. */
export const PASSWORD_PERMIT_FAILED = "PASSWORD_PERMIT_FAILED";

/** خطأ يُرمى حين يرفض الحجز كتابةً لأن كتابة أخرى للمستخدم ما زالت قائمة. */
export class PasswordWriteBusyError extends Error {
  constructor() {
    super(PASSWORD_WRITE_BUSY);
    this.name = "PasswordWriteBusyError";
  }
}

/** عمليات الحجز حول استدعاء GoTrue، مربوطة بمستخدم ومحاولة واحدة. */
export interface PasswordWriteStore {
  /** يصدر تصريح الكتابة إن كان الحجز ما زال لهذه المحاولة؛ false إن لم يعد لها. */
  permit: () => Promise<boolean>;
  /** يُبطل بيانات الاستعادة المفتوحة ثم يحرّر حجز هذه المحاولة؛ false إن لم يعد لها. */
  finalize: () => Promise<boolean>;
  /** يحرّر حجز هذه المحاولة وحدها؛ يرمي عند الفشل. */
  release: () => Promise<void>;
  /** يحوّل حجز هذه المحاولة إلى فترة الانتظار؛ false إن لم يعد لها. */
  hold: () => Promise<boolean>;
  /**
   * true حين يترك إنهاءٌ لم يعد يملك الحجز عملاً ناقصاً (إزالة وسم التغيير الإجباري
   * بعد الاستعادة)، فيُبلَّغ كفشل تنظيف لا كنجاح عادي.
   */
  finalizeMustOwn?: boolean;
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
 * يشغّل خطوة لاحقة ويعيد نتيجتها، ويسجّل فشلها برمز ثابت بدل رميه (فيعيد null).
 *
 * Steps after the GoTrue call must never undo the answer the person gets,
 * so a failure is reported, not thrown; the caller learns of it from the
 * returned value.
 */
async function runStep<T>(
  scope: string,
  failureCode: string,
  step: () => Promise<T>,
): Promise<T | null> {
  try {
    return await step();
  } catch {
    logStepFailure(scope, failureCode);
    return null;
  }
}

/**
 * يعيد فتح بيانات الاستعادة ويحرّر الحجز حين لا تُكتب كلمة المرور.
 */
async function compensate(
  store: PasswordWriteStore,
  scope: string,
  onRejected?: () => Promise<void>,
): Promise<void> {
  if (onRejected) await runStep(scope, "CREDENTIAL_RESTORE_FAILED", onRejected);
  await runStep(scope, "RESERVATION_RELEASE_FAILED", store.release);
}

/**
 * يحرّر حجز الكتابة بعد رفضٍ أو فشلٍ قبل GoTrue، ويسجّل فشله برمز ثابت بدل رميه.
 *
 * The refusal is what the caller answers with; a failed release only leaves
 * the reservation to expire on its own (60 s).
 */
export async function releaseReservationQuietly(
  store: Pick<PasswordWriteStore, "release">,
  scope: string,
): Promise<void> {
  await runStep(scope, "RESERVATION_RELEASE_FAILED", store.release);
}

/**
 * يصدر تصريح الكتابة قبل GoTrue مباشرة، ويعوّض ثم يرمي إن رُفض أو فشل.
 *
 * A refusal means the reservation expired or a newer attempt took it over
 * while this caller was preparing: nothing may be written, and the caller
 * answers busy. A database error throws a fixed code, never the DB text.
 */
async function issuePermit(
  store: PasswordWriteStore,
  scope: string,
  onRejected?: () => Promise<void>,
): Promise<void> {
  let permitted: boolean;
  try {
    permitted = await store.permit();
  } catch {
    // No `cause`: the PostgREST error carries DB text a caller could log.
    logStepFailure(scope, PASSWORD_PERMIT_FAILED);
    await compensate(store, scope, onRejected);
    throw new Error(PASSWORD_PERMIT_FAILED);
  }
  if (!permitted) {
    logStepFailure(scope, "PASSWORD_PERMIT_REFUSED");
    await compensate(store, scope, onRejected);
    throw new PasswordWriteBusyError();
  }
}

/**
 * يحوّل الحجز إلى فترة الانتظار، ويعيد المحاولة مرة واحدة إن رمى الاستدعاء الأول، ويعيد
 * نتيجته: قُبل، أو رفضته القاعدة (المحاولة لم تعد تملك الحجز)، أو فشل.
 *
 * Without the hold a lost answer leaves no ambiguous event, so the code or
 * link could be reused against a password that did change. One retry covers
 * a transient DB blip; after it only a fixed code is logged and the
 * reservation expires on its own. Only "refused" is a positive signal that a
 * newer attempt owns the user, and only the first call's answer can give it;
 * a failure must not be mistaken for it.
 */
async function holdWithRetry(
  store: PasswordWriteStore,
  scope: string,
): Promise<"held" | "refused" | "failed"> {
  let held: boolean;
  try {
    held = await store.hold();
  } catch {
    // The first call may have committed and deleted the reservation before
    // its answer was lost, so a false retry proves nothing: only an answered
    // first call can be a refusal.
    const retried = await runStep(scope, "PASSWORD_HOLD_FAILED", store.hold);
    if (retried) return "held";
    if (retried === false) logStepFailure(scope, "PASSWORD_HOLD_FAILED");
    return "failed";
  }
  if (held) return "held";
  logStepFailure(scope, "PASSWORD_HOLD_REFUSED");
  return "refused";
}

/**
 * يُنهي جلسات المستخدم بعد ردّ ملتبس من GoTrue، ويسجّل فشله برمز ثابت دون أن يرمي.
 *
 * GoTrue may have written the new password: whoever held a session on the
 * old one is signed out, as after a success. The answer to the person stays
 * the same; this is best effort only.
 */
async function sweepAfterAmbiguous(
  scope: string,
  signOut: () => Promise<{ error: unknown }>,
): Promise<void> {
  await runStep(scope, "SESSION_REVOKE_FAILED", async () => {
    const result = await signOut();
    if (result.error) throw new Error("SESSION_REVOKE_FAILED");
  });
}

/** خيارات الكتابة: نطاق السجل، وتعويض الرفض، وإنهاء الجلسات بعد الرد الملتبس. */
export interface PasswordWriteOptions {
  scope: string;
  onRejected?: () => Promise<void>;
  /** ينهي جلسات المستخدم (`signOutAuthUser`)؛ يُستدعى بعد الرد الملتبس وحده. */
  signOutOnAmbiguous?: () => Promise<{ error: unknown }>;
}

/**
 * يصدر التصريح ثم يستدعي GoTrue لكتابة كلمة المرور وينفّذ الخطوات اللاحقة بترتيب D7.
 *
 * Throws only before the GoTrue call (permit refused or failed); never for a
 * step after it: each failure is logged with a fixed code. A definitive
 * refusal keeps GoTrue's message (password policy text the signed-in screens
 * already show); nothing else is passed on. A failed finalize is reported as
 * `revokeFailed`, so the caller audits and answers with a fixed cleanup
 * code; open credentials were already closed when the permit was issued. So
 * is a finalize that found its lease expired when the store needed it to
 * clear the forced-change flag (`finalizeMustOwn`): the password changed but
 * the flag was kept.
 * An ambiguous answer persists the hold first, then sweeps the sessions only
 * when the hold was accepted: a refused hold means a newer attempt owns the
 * user now, and its sessions were opened after its own write; an unknown
 * outcome (the hold threw twice) cannot prove ownership either.
 */
export async function writePasswordUnderReservation(
  store: PasswordWriteStore,
  run: () => Promise<AuthLikeResult>,
  options: PasswordWriteOptions,
): Promise<PasswordWriteResult> {
  const { scope, onRejected, signOutOnAmbiguous } = options;
  await issuePermit(store, scope, onRejected);
  const outcome = await updatePasswordWithOutcome(run);
  if (outcome.kind === "ambiguous") {
    const hold = await holdWithRetry(store, scope);
    // Fail closed: sweep unless the DB said a newer attempt owns the user.
    if (hold !== "refused" && signOutOnAmbiguous) {
      await sweepAfterAmbiguous(scope, signOutOnAmbiguous);
    }
    logStepFailure(scope, "PASSWORD_UPDATE_AMBIGUOUS");
    return { kind: "ambiguous" };
  }
  if (outcome.kind === "rejected") {
    await compensate(store, scope, onRejected);
    return { kind: "rejected", message: outcome.message };
  }
  const finalized = await runStep(scope, CREDENTIAL_REVOKE_FAILED, store.finalize);
  if (finalized === false) logStepFailure(scope, "RESERVATION_NOT_OWNED");
  const flagKept = finalized === false && store.finalizeMustOwn === true;
  if (flagKept) logStepFailure(scope, FORCED_CHANGE_FLAG_KEPT);
  return { kind: "ok", revokeFailed: finalized === null || flagKept };
}
