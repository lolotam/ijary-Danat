/**
 * تصنيف نتيجة تحديث كلمة المرور في GoTrue: نجح، أو رُفض رفضاً قاطعاً، أو غير محسوم (D7).
 *
 * The reset flows consume their code or link BEFORE asking GoTrue for the new
 * password, so what they do next depends on whether the password could have
 * changed. A 4xx is a definitive refusal (password policy, unknown user): the
 * consume may be compensated. A timeout, a network error or a 5xx is
 * ambiguous — GoTrue may have written the password after we stopped
 * listening — so the consume stays and the user is held for a few minutes
 * (`record_password_reset_ambiguous`).
 */

/** أقصى مدة ننتظرها ردّ GoTrue على تحديث كلمة المرور قبل اعتبار النتيجة غير محسومة. */
export const PASSWORD_UPDATE_TIMEOUT_MS = 10_000;

/** نتيجة تحديث كلمة المرور بعد التصنيف. */
export type PasswordUpdateOutcome =
  | { kind: "ok" }
  | { kind: "rejected"; message: string }
  | { kind: "ambiguous"; message: string };

/** شكل الخطأ الذي يعيده عميل GoTrue الإداري. */
interface AuthLikeError {
  message?: string;
  status?: number;
}

/** شكل ردّ استدعاء GoTrue الإداري. */
interface AuthLikeResult {
  error: AuthLikeError | null;
}

/** خطأ داخلي يميّز انتهاء المهلة عن أخطاء الشبكة الأخرى. */
class PasswordUpdateTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`GoTrue did not answer within ${timeoutMs / 1000}s`);
    this.name = "PasswordUpdateTimeoutError";
  }
}

/**
 * يخبر هل حالة HTTP رفضٌ قاطع لم يُطبَّق معه أي تغيير.
 *
 * 408 (request timeout) is a 4xx that does not prove the write never
 * happened, so it is treated like a timeout.
 */
function isDefinitiveRejection(status: number | undefined): boolean {
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

/**
 * ينفّذ تحديث كلمة المرور بمهلة صريحة ويصنّف نتيجته إلى نجاح أو رفض قاطع أو غير محسوم.
 *
 * supabase-js gives the admin call no per-request abort signal, so the
 * timeout is a race: the request may still land after we stop waiting, which
 * is exactly why a timeout is classed ambiguous and never compensated.
 */
export async function updatePasswordWithOutcome(
  run: () => Promise<AuthLikeResult>,
  timeoutMs: number = PASSWORD_UPDATE_TIMEOUT_MS,
): Promise<PasswordUpdateOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PasswordUpdateTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    const result = await Promise.race([run(), timeout]);
    if (!result.error) return { kind: "ok" };
    const message = result.error.message || "auth service error";
    return isDefinitiveRejection(result.error.status)
      ? { kind: "rejected", message }
      : { kind: "ambiguous", message };
  } catch (error) {
    return { kind: "ambiguous", message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}
