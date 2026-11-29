import { PasswordWriteBusyError, type PasswordWriteStore } from "@/auth/passwordWrite.server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * حجز كتابة كلمة مرور مشرف المنصة ومخزن خطواته (migration 349، D7)، بدور `service_role`.
 */

/** مشرف المنصة والمحاولة التي حجزت كتابة كلمة مروره. */
export interface PlatformPasswordWriteAttempt {
  userId: string;
  attemptId: string;
}

/**
 * يحجز كتابة كلمة مرور مشرف المنصة قبل استدعاء GoTrue، ويعيد المحاولة.
 *
 * Throws `PasswordWriteBusyError` when a recovery or another change of the
 * same admin is in flight or ended ambiguously minutes ago.
 */
export async function reservePlatformPasswordWrite(
  userId: string,
): Promise<PlatformPasswordWriteAttempt> {
  const { data, error } = await supabaseAdmin.rpc("reserve_platform_password_write", {
    p_user_id: userId,
  });
  if (error) {
    throw new Error("reserve_platform_password_write failed: PASSWORD_WRITE_RESERVE_FAILED");
  }
  if (!data) throw new PasswordWriteBusyError();
  return { userId, attemptId: data };
}

/**
 * يبني مخزن خطوات ما بعد GoTrue لمحاولة كتابة واحدة لمشرف المنصة.
 */
export function platformPasswordWriteStore(
  attempt: PlatformPasswordWriteAttempt,
): PasswordWriteStore {
  const args = { p_user_id: attempt.userId, p_attempt_id: attempt.attemptId };
  /**
   * ينفّذ دالة الحجز المسمّاة ويرمي برمز ثابت عند الفشل.
   */
  const call = async (
    fn:
      | "finalize_platform_password_reset"
      | "release_platform_password_reset_inflight"
      | "record_platform_password_reset_ambiguous",
  ) => {
    const { error } = await supabaseAdmin.rpc(fn, args);
    if (error) throw new Error(`${fn} failed`);
  };
  return {
    finalize: () => call("finalize_platform_password_reset"),
    release: () => call("release_platform_password_reset_inflight"),
    hold: () => call("record_platform_password_reset_ambiguous"),
  };
}
