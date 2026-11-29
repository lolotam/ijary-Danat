import type { SupabaseClient } from "@supabase/supabase-js";

import { PasswordWriteBusyError, type PasswordWriteStore } from "@/auth/passwordWrite.server";
import type { Database } from "@/integrations/supabase/database.types";

/**
 * حجز كتابة كلمة مرور مستخدم الشركة ومخزن خطواته (migrations 348 و350، D7).
 *
 * `companyId` is passed only by the super admin's reset of a company user,
 * which runs as `service_role` and may target a suspended company; on a
 * `company_service` client the database ignores it and uses its own context.
 */

/** المستخدم والمحاولة التي حجزت كتابة كلمة مروره. */
export interface PasswordWriteAttempt {
  userId: string;
  attemptId: string;
}

/**
 * يحجز كتابة كلمة مرور لمستخدم الشركة قبل استدعاء GoTrue، ويعيد المحاولة.
 *
 * Throws `PasswordWriteBusyError` when another write of the user is in flight
 * or ended ambiguously minutes ago; nothing is written then.
 */
export async function reserveCompanyPasswordWrite(
  db: SupabaseClient<Database>,
  userId: string,
  companyId?: string,
): Promise<PasswordWriteAttempt> {
  const { data, error } = await db.rpc("reserve_password_write", {
    p_user_id: userId,
    ...(companyId ? { p_company_id: companyId } : {}),
  });
  if (error) throw new Error("reserve_password_write failed: PASSWORD_WRITE_RESERVE_FAILED");
  if (!data) throw new PasswordWriteBusyError();
  return { userId, attemptId: data };
}

/**
 * يبني مخزن خطوات ما بعد GoTrue لمحاولة كتابة واحدة لمستخدم الشركة.
 *
 * Every call names the attempt id, so a caller that outlived its
 * reservation never frees, holds or finalizes a newer attempt's.
 */
export function companyPasswordWriteStore(
  db: SupabaseClient<Database>,
  attempt: PasswordWriteAttempt,
  companyId?: string,
): PasswordWriteStore {
  const args = {
    p_user_id: attempt.userId,
    p_attempt_id: attempt.attemptId,
    ...(companyId ? { p_company_id: companyId } : {}),
  };
  /**
   * ينفّذ دالة الحجز المسمّاة ويرمي برمز ثابت عند الفشل.
   */
  const call = async (
    fn:
      | "finalize_password_reset"
      | "release_password_reset_inflight"
      | "record_password_reset_ambiguous",
  ) => {
    const { error } = await db.rpc(fn, args);
    if (error) throw new Error(`${fn} failed`);
  };
  return {
    finalize: () => call("finalize_password_reset"),
    release: () => call("release_password_reset_inflight"),
    hold: () => call("record_password_reset_ambiguous"),
  };
}
