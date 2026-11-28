import type { SupabaseClient } from "@supabase/supabase-js";

import { classifyIdentifier, nationalPhoneDigits } from "@/auth/loginIdentity";
import type { Database } from "@/integrations/supabase/database.types";

/**
 * أدوات الحساب المشتركة بين استعادة كلمة المرور بالرابط وبالرمز: حلّ المعرّف داخل
 * شركة المضيف، وإزالة وسم التغيير الإجباري، وإبطال روابط الاستعادة المفتوحة.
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

/**
 * يعلن الرموز المفتوحة الأخرى لهذا المستخدم في هذه الشركة منتهية.
 *
 * Open reset links die the moment a password actually changes, whichever flow
 * changed it: a link mailed before a forced first-sign-in change must not still
 * be able to set the password afterwards.
 */
export async function revokeOpenTokens(
  db: SupabaseClient<Database>,
  companyId: string,
  userId: string,
  keepTokenId: string | null,
): Promise<void> {
  const revokedAt = new Date().toISOString();
  let query = db
    .from("password_reset_tokens")
    .update({ expires_at: revokedAt })
    .eq("company_id", companyId)
    .eq("user_id", userId)
    .is("used_at", null)
    .gt("expires_at", revokedAt);
  if (keepTokenId) query = query.neq("id", keepTokenId);
  const { error } = await query;
  if (error) throw new Error(`password_reset_tokens revoke failed: ${error.message}`);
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
 * يسجّل نتيجة غير محسومة لتحديث كلمة المرور ويفعّل مهلة الانتظار للمستخدم (D7).
 *
 * GoTrue may still write the password after a timeout or a 5xx, so for the
 * next minutes every consume of this user with a valid code or link answers
 * `held` instead of letting it race the late write (a wrong code still answers
 * invalid, so the hold is no oracle). The audit row is written first:
 * if the hold itself fails, the ambiguous outcome is still on record.
 */
export async function holdAmbiguousReset(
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
  if (audit.error) console.error("ambiguous reset audit failed:", audit.error.message);
  const held = await db.rpc("record_password_reset_ambiguous", { p_user_id: userId });
  if (held.error) console.error("record_password_reset_ambiguous failed:", held.error.message);
}
