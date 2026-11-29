import type { SupabaseClient } from "@supabase/supabase-js";

import { classifyIdentifier, nationalPhoneDigits } from "@/auth/loginIdentity";
import type { Database } from "@/integrations/supabase/database.types";
import { signOutAuthUser } from "@/platform/authAdmin.server";

/**
 * أدوات الحساب المشتركة بين استعادة كلمة المرور بالرابط وبالرمز: حلّ المعرّف داخل
 * شركة المضيف، وإزالة وسم التغيير الإجباري، وتدقيق النتيجة الغامضة، والتنظيف بعد
 * نجاح الاستعادة.
 *
 * Moved out of `passwordReset.ts` so the code flow (`passwordResetCode.server.ts`)
 * resolves accounts and cleans up after a reset with exactly the same rules as
 * the emailed-link flow, instead of a second copy drifting from the first.
 */

/**
 * يحدّد معرّف الحساب الذي يطابق المعرّف المكتوب داخل شركة المضيف فقط، أو null عند اللبس.
 *
 * Same contract as `findAccountEmail` in `signInWithIdentifier.ts`: a lookup
 * returning more than one row resolves to nothing, because picking one would
 * start a recovery for an account the person may not own.
 */
export async function resolveAccountId(
  db: SupabaseClient<Database>,
  identifier: string,
): Promise<string | null> {
  const value = identifier.trim();
  const kind = classifyIdentifier(identifier);

  if (kind === "email" || kind === "username") {
    // `username` and `email` are citext, so the match is case-insensitive in
    // the database rather than by lowercasing here.
    const column = kind === "email" ? "email" : "username";
    const { data, error } = await db.from("profiles").select("id").eq(column, value).limit(2);
    if (error) throw new Error(`profiles lookup failed: ${error.message}`);
    return data?.length === 1 ? data[0].id : null;
  }

  const digits = nationalPhoneDigits(value);
  if (!digits) return null;

  // `phone` is free text, so the suffix comparison happens in SQL over a
  // digits-only projection (`find_profiles_by_phone_digits`).
  const { data, error } = await db.rpc("find_profiles_by_phone_digits", { _digits: digits });
  if (error) throw new Error(`find_profiles_by_phone_digits failed: ${error.message}`);
  const matches = (data ?? []) as Array<{ id: string }>;
  return matches.length === 1 ? matches[0].id : null;
}

/** بيانات ملف المستخدم المطلوبة للتحقق من الشركة ووسم التغيير الإجباري. */
export interface CallerProfile {
  mustChangePassword: boolean;
  email: string | null;
  username: string | null;
}

/**
 * يتحقق من انتماء المستخدم المسجَّل دخوله إلى شركة المضيف ويعيد وسم التغيير الإجباري ومعرّفاته.
 *
 * Reads `profiles.company_id` through the RLS-scoped `companyClient`; a bearer
 * token belonging to another company returns no row and is refused with the
 * same generic `Unauthorized` error as `requireSupabaseAuth`.
 */
export async function assertProfileInCompany(
  db: SupabaseClient<Database>,
  companyId: string,
  userId: string,
): Promise<CallerProfile> {
  const { data, error } = await db
    .from("profiles")
    .select("company_id, must_change_password, email, username")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error("profiles lookup failed: PROFILE_LOOKUP_FAILED");
  if (!data || data.company_id !== companyId) {
    throw new Error("Unauthorized");
  }
  return {
    mustChangePassword: data.must_change_password,
    email: data.email,
    username: data.username,
  };
}

/**
 * يزيل وسم «يجب تغيير كلمة المرور» عن ملف المستخدم.
 *
 * Runs as `company_service`, where `auth.uid()` is null — the only path
 * migration 316's self-update guard leaves open, so a signed-in user can never
 * clear the flag themselves. Returns the renter link so callers can route the
 * person to the right sign-in page afterwards.
 */
export async function clearMustChangePassword(
  db: SupabaseClient<Database>,
  userId: string,
): Promise<{ tenantId: string | null }> {
  const { data, error } = await db
    .from("profiles")
    .update({ must_change_password: false })
    .eq("id", userId)
    .select("tenant_id")
    .single();
  if (error) throw new Error(`profiles flag clear failed: ${error.message}`);
  return { tenantId: data.tenant_id };
}

/**
 * يدقّق نتيجة غير محسومة لتحديث كلمة المرور بعد أن سُجّلت فترة الانتظار (D7).
 *
 * The hold itself is persisted first, by `writePasswordUnderReservation`
 * (owner-checked, migration 348); this audit row only records it, so a slow
 * or failed audit write can never delay or skip the hold.
 */
export async function auditAmbiguousReset(
  db: SupabaseClient<Database>,
  userId: string,
  via: "email" | "whatsapp" | "link",
): Promise<void> {
  const audit = await db.rpc("write_audit", {
    p_action: "auth.password_reset.ambiguous",
    p_entity_type: "user",
    p_entity_id: userId,
    p_before: null,
    p_after: { via },
    p_result: "failure",
    p_error_code: "PASSWORD_UPDATE_AMBIGUOUS",
  });
  if (audit.error) console.error("[password-reset] AMBIGUOUS_AUDIT_FAILED");
}

/** نتيجة التنظيف بعد الاستعادة: هل فشلت خطوة، ورابط المستأجر إن قُرئ. */
export interface ResetCleanup {
  cleanupFailed: boolean;
  tenantId: string | null;
}

/**
 * ينهي الحساب بعد أن قبل GoTrue كلمة المرور وبعد إنهاء الحجز: الجلسات ووسم التغيير
 * الإجباري. لا يرمي أبداً.
 *
 * Open links and codes are already revoked by the finalize RPC, which runs
 * first; these two steps can no longer skip it. Each is tried, a failure is
 * logged with a fixed code, and the caller audits with `cleanup_failed`.
 */
export async function cleanUpAfterReset(
  db: SupabaseClient<Database>,
  userId: string,
): Promise<ResetCleanup> {
  const result: ResetCleanup = { cleanupFailed: false, tenantId: null };
  const steps: Array<[string, () => Promise<void>]> = [
    [
      "SESSION_REVOKE_FAILED",
      async () => {
        const signedOut = await signOutAuthUser(userId);
        if (signedOut.error) throw new Error("sign-out failed");
      },
    ],
    [
      "FLAG_CLEAR_FAILED",
      async () => {
        result.tenantId = (await clearMustChangePassword(db, userId)).tenantId;
      },
    ],
  ];
  for (const [code, step] of steps) {
    try {
      await step();
    } catch {
      result.cleanupFailed = true;
      console.error(`[password-reset] ${code}`);
    }
  }
  return result;
}
