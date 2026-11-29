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
 *   - definitively refused: revoke the permit first; only when it was still
 *     unspent (GoTrue's update never reached `auth.users`) run the caller's
 *     compensation (reopen the code or link), then release. A spent permit
 *     means a write did reach the table, so the refusal is treated as
 *     ambiguous;
 *   - failed permit: the permit RPC may have committed with its answer lost,
 *     so revoke the permit first, exactly as after a refusal; only an unspent
 *     permit (or one never issued) lets the caller's compensation reopen the
 *     credential. A spent or unknown permit takes the ambiguous path and
 *     reopens nothing, because the password may have changed behind it;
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
   * يُلغي تصريح الكتابة بعد رفض GoTrue؛ true إن لم يُستهلك بعد، false إن استُهلك أو لم يعد
   * الحجز لهذه المحاولة.
   */
  revokePermit: () => Promise<boolean>;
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
 *
 * The failed permit is the dangerous case: its RPC may have committed with
 * its answer lost, so the permit may be live. It is revoked before anything
 * reopens a credential (see `settleFailedPermit`).
 */
async function issuePermit(
  store: PasswordWriteStore,
  options: PasswordWriteOptions,
): Promise<void> {
  const { scope } = options;
  let permitted: boolean;
  try {
    permitted = await store.permit();
  } catch {
    // No `cause`: the PostgREST error carries DB text a caller could log.
    await settleFailedPermit(store, options);
    logStepFailure(scope, PASSWORD_PERMIT_FAILED);
    throw new Error(PASSWORD_PERMIT_FAILED);
  }
  if (!permitted) {
    logStepFailure(scope, "PASSWORD_PERMIT_REFUSED");
    await compensate(store, scope, options.onRejected);
    throw new PasswordWriteBusyError();
  }
}

/**
 * يلغي تصريح الكتابة بعد فشل إصداره، ثم يعوّض أو يُنهي المحاولة كملتبسة.
 *
 * The permit RPC may have committed with its answer lost, so the permit may
 * be live: it is revoked before anything reopens a credential. Only an
 * unspent permit (or one never issued) lets the compensation reopen the code
 * or link; a spent or unknown one leaves it closed and ends the attempt
 * ambiguously, because the password may have changed behind it.
 */
async function settleFailedPermit(
  store: PasswordWriteStore,
  options: PasswordWriteOptions,
): Promise<void> {
  const { scope, onRejected } = options;
  const unspent = await runStep(scope, "PERMIT_REVOKE_FAILED", store.revokePermit);
  if (unspent === true) {
    await compensate(store, scope, onRejected);
    return;
  }
  await holdAndSweep(store, options);
  logStepFailure(scope, "PASSWORD_PERMIT_SPENT");
}

/**
 * يحوّل الحجز إلى فترة الانتظار، ويعيد المحاولة مرة واحدة إن رمى الاستدعاء الأول، ويسجّل
 * رفض القاعدة أو الفشل برمز ثابت دون أن يرمي.
 *
 * Without the hold a lost answer leaves no ambiguous event, so the code or
 * link could be reused against a password that did change. One retry covers
 * a transient DB blip; after it only a fixed code is logged and the
 * reservation expires on its own. A refusal (the reservation already belongs
 * to a newer attempt) is logged only: the first call may have committed and
 * deleted the reservation before its answer was lost, so a false retry is
 * logged as a failure, not a refusal.
 */
async function holdWithRetry(store: PasswordWriteStore, scope: string): Promise<void> {
  let held: boolean;
  try {
    held = await store.hold();
  } catch {
    const retried = await runStep(scope, "PASSWORD_HOLD_FAILED", store.hold);
    if (retried === false) logStepFailure(scope, "PASSWORD_HOLD_FAILED");
    return;
  }
  if (!held) logStepFailure(scope, "PASSWORD_HOLD_REFUSED");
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
 * يثبّت فترة الانتظار ثم ينهي جلسات المستخدم: مسار الرد الملتبس المشترك.
 *
 * The hold comes first because it is the only record that the attempt ended
 * ambiguously; the sweep follows whatever the hold answered, because a newer
 * reservation proves only that another attempt started.
 */
async function holdAndSweep(
  store: PasswordWriteStore,
  options: PasswordWriteOptions,
): Promise<void> {
  await holdWithRetry(store, options.scope);
  if (options.signOutOnAmbiguous) {
    await sweepAfterAmbiguous(options.scope, options.signOutOnAmbiguous);
  }
}

/**
 * يُنهي كتابةً ملتبسة: يثبّت فترة الانتظار ثم يُنهي الجلسات ويسجّل الرمز الثابت.
 */
async function settleAmbiguous(
  store: PasswordWriteStore,
  options: PasswordWriteOptions,
  code: string,
): Promise<PasswordWriteResult> {
  await holdAndSweep(store, options);
  logStepFailure(options.scope, code);
  return { kind: "ambiguous" };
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
 * A refusal reopens the code or link only after the permit is revoked
 * unspent; a spent, unrevocable or unknown permit takes the ambiguous path,
 * because GoTrue's update may have committed despite the error it returned.
 * A failed permit RPC revokes before compensating, for the same reason: the
 * permit may have been issued with its answer lost, so only an unspent (or
 * never issued) permit reopens the credential.
 * An ambiguous answer persists the hold first, then always sweeps the
 * sessions, whatever the hold answered: a newer reservation proves only that
 * another attempt started, not that it wrote or revoked anything, so it can
 * never stand in for this sweep (fail closed).
 */
export async function writePasswordUnderReservation(
  store: PasswordWriteStore,
  run: () => Promise<AuthLikeResult>,
  options: PasswordWriteOptions,
): Promise<PasswordWriteResult> {
  const { scope, onRejected } = options;
  await issuePermit(store, options);
  const outcome = await updatePasswordWithOutcome(run);
  if (outcome.kind === "ambiguous") {
    return settleAmbiguous(store, options, "PASSWORD_UPDATE_AMBIGUOUS");
  }
  if (outcome.kind === "rejected") {
    const unspent = await runStep(scope, "PERMIT_REVOKE_FAILED", store.revokePermit);
    if (unspent !== true) return settleAmbiguous(store, options, "PASSWORD_PERMIT_SPENT");
    await compensate(store, scope, onRejected);
    return { kind: "rejected", message: outcome.message };
  }
  const finalized = await runStep(scope, CREDENTIAL_REVOKE_FAILED, store.finalize);
  if (finalized === false) logStepFailure(scope, "RESERVATION_NOT_OWNED");
  const flagKept = finalized === false && store.finalizeMustOwn === true;
  if (flagKept) logStepFailure(scope, FORCED_CHANGE_FLAG_KEPT);
  return { kind: "ok", revokeFailed: finalized === null || flagKept };
}
