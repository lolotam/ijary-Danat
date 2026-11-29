import type { SupabaseClient } from "@supabase/supabase-js";

import {
  isDefinitivePermitRejection,
  PasswordPermitRejectedError,
  PasswordWriteBusyError,
  type PasswordWriteStore,
} from "@/auth/passwordWrite.server";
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

/** خيارات مخزن خطوات كتابة كلمة مرور مستخدم الشركة. */
export interface CompanyPasswordWriteOptions {
  /** شركة المستخدم، لعميل `service_role` وحده (إعادة التعيين من مشرف المنصة). */
  companyId?: string;
  /** يزيل وسم التغيير الإجباري عند الإنهاء، للاستعادة والتغيير الذاتي وحدهما. */
  clearMustChange?: boolean;
  /** يضع وسم التغيير الإجباري مع التصريح، لإعادة التعيين من مشرف المنصة وحدها. */
  setMustChange?: boolean;
}

/**
 * يبني مخزن خطوات كتابة واحدة لمستخدم الشركة: التصريح قبل GoTrue وما بعده.
 *
 * Every call names the attempt id, so a caller that outlived its
 * reservation never frees, holds or finalizes a newer attempt's. The flag
 * clear rides on the finalize RPC so it runs only while this attempt still
 * owns the reservation (an older recovery never clears a newer forced
 * change set by a super admin). The flag set rides on the permit RPC for the
 * same reason: a reset that lost its reservation never flags the account.
 */
export function companyPasswordWriteStore(
  db: SupabaseClient<Database>,
  attempt: PasswordWriteAttempt,
  options: CompanyPasswordWriteOptions = {},
): PasswordWriteStore {
  const { companyId, clearMustChange = false, setMustChange = false } = options;
  const args = {
    p_user_id: attempt.userId,
    p_attempt_id: attempt.attemptId,
    ...(companyId ? { p_company_id: companyId } : {}),
  };
  /**
   * ينفّذ دالة الحجز المسمّاة ويعيد قيمتها المنطقية، ويرمي برمز ثابت عند الفشل.
   */
  const call = async (
    fn:
      | "release_password_reset_inflight"
      | "record_password_reset_ambiguous"
      | "revoke_password_write_permit",
  ): Promise<boolean> => {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new Error(`${fn} failed`);
    return data === true;
  };
  return {
    permit: async () => {
      const { data, error } = await db.rpc("issue_password_write_permit", {
        ...args,
        ...(setMustChange ? { p_set_must_change: true } : {}),
      });
      if (error) {
        if (isDefinitivePermitRejection(error)) throw new PasswordPermitRejectedError();
        throw new Error("issue_password_write_permit failed");
      }
      return data === true;
    },
    finalize: async () => {
      const { data, error } = await db.rpc("finalize_password_reset", {
        ...args,
        p_clear_must_change: clearMustChange,
      });
      if (error) throw new Error("finalize_password_reset failed");
      return data === true;
    },
    release: async () => {
      await call("release_password_reset_inflight");
    },
    hold: () => call("record_password_reset_ambiguous"),
    revokePermit: () => call("revoke_password_write_permit"),
    // Finalize clears the forced-change flag only for the attempt that still
    // holds a live lease; a refused finalize must reach the caller.
    finalizeMustOwn: clearMustChange,
  };
}
