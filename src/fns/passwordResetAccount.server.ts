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

/** صيغة اسم المستخدم المعتمدة في `createAppUser`: من 3 إلى 64 محرفاً من الحروف والأرقام و`.` و`_` و`-`. */
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,64}$/;

/** نتيجة بحث مفرد في `profiles`: المعرّف إن وُجد واحد، ووسم اللبس إن تعددت الصفوف. */
interface AccountLookupResult {
  id: string | null;
  ambiguous: boolean;
}

/**
 * يبحث عن معرّف حساب واحد في عمود نصي (`email` أو `username`)، أو يعيد التباساً عند التعدد.
 *
 * `username` and `email` are citext, so the match is case-insensitive in
 * the database rather than by lowercasing here.
 */
async function lookupProfileByColumn(
  db: SupabaseClient<Database>,
  column: "email" | "username",
  value: string,
): Promise<AccountLookupResult> {
  const { data, error } = await db.from("profiles").select("id").eq(column, value).limit(2);
  if (error) throw new Error(`profiles lookup failed: ${error.message}`);
  if (!data || data.length === 0) return { id: null, ambiguous: false };
  if (data.length > 1) return { id: null, ambiguous: true };
  return { id: data[0].id, ambiguous: false };
}

/**
 * يبحث عن معرّف حساب واحد بآخر 8 أرقام من الجوال، أو يعيد التباساً عند التعدد.
 *
 * `phone` is free text, so the suffix comparison happens in SQL over a
 * digits-only projection (`find_profiles_by_phone_digits`).
 */
async function lookupProfileByPhone(
  db: SupabaseClient<Database>,
  digits: string,
): Promise<AccountLookupResult> {
  const { data, error } = await db.rpc("find_profiles_by_phone_digits", { _digits: digits });
  if (error) throw new Error(`find_profiles_by_phone_digits failed: ${error.message}`);
  const matches = (data ?? []) as Array<{ id: string }>;
  if (matches.length === 0) return { id: null, ambiguous: false };
  if (matches.length > 1) return { id: null, ambiguous: true };
  return { id: matches[0].id, ambiguous: false };
}

/**
 * يحدّد معرّف الحساب الذي يطابق المعرّف المكتوب داخل شركة المضيف فقط، أو null عند اللبس.
 *
 * Same contract as `findAccountEmail` in `signInWithIdentifier.ts`: a lookup
 * returning more than one row resolves to nothing, because picking one would
 * start a recovery for an account the person may not own.
 * An input classified as a phone that also fits `USERNAME_PATTERN` (such as an
 * all-digit username) checks both phone and username in parallel so found and
 * not-found keep the same round trips, returning null if both match different
 * profiles.
 */
export async function resolveAccountId(
  db: SupabaseClient<Database>,
  identifier: string,
): Promise<string | null> {
  const value = identifier.trim();
  const kind = classifyIdentifier(identifier);

  if (kind === "email" || kind === "username") {
    const match = await lookupProfileByColumn(db, kind, value);
    return match.ambiguous ? null : match.id;
  }

  const digits = nationalPhoneDigits(value);
  if (!digits) return null;

  if (!USERNAME_PATTERN.test(value)) {
    const phoneMatch = await lookupProfileByPhone(db, digits);
    return phoneMatch.ambiguous ? null : phoneMatch.id;
  }

  const [phoneMatch, usernameMatch] = await Promise.all([
    lookupProfileByPhone(db, digits),
    lookupProfileByColumn(db, "username", value),
  ]);
  if (phoneMatch.ambiguous || usernameMatch.ambiguous) return null;
  if (phoneMatch.id && usernameMatch.id && phoneMatch.id !== usernameMatch.id) return null;
  return phoneMatch.id ?? usernameMatch.id;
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
 * يقرأ رابط المستأجر في ملف المستخدم ليوجَّه الشخص إلى صفحة الدخول المناسبة.
 *
 * The forced-change flag is no longer cleared here: `finalize_password_reset`
 * clears it in the same transaction that releases the attempt's own
 * reservation, so an older recovery can never clear a flag a newer super
 * admin reset just set.
 */
async function readRenterLink(
  db: SupabaseClient<Database>,
  userId: string,
): Promise<{ tenantId: string | null }> {
  const { data, error } = await db.from("profiles").select("tenant_id").eq("id", userId).single();
  if (error) throw new Error("profiles read failed");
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
 * ينهي الحساب بعد أن قبل GoTrue كلمة المرور وبعد إنهاء الحجز: يلغي الجلسات ويقرأ رابط
 * المستأجر. لا يرمي أبداً.
 *
 * Open links and codes are already revoked, and the forced-change flag
 * already cleared, by the finalize RPC, which runs first. A failed sign-out
 * is logged with a fixed code and the caller audits with `cleanup_failed`;
 * a failed renter-link read only loses the portal redirect hint.
 */
export async function cleanUpAfterReset(
  db: SupabaseClient<Database>,
  userId: string,
): Promise<ResetCleanup> {
  const result: ResetCleanup = { cleanupFailed: false, tenantId: null };
  try {
    const signedOut = await signOutAuthUser(userId);
    if (signedOut.error) throw new Error("sign-out failed");
  } catch {
    result.cleanupFailed = true;
    console.error("[password-reset] SESSION_REVOKE_FAILED");
  }
  try {
    result.tenantId = (await readRenterLink(db, userId)).tenantId;
  } catch {
    console.error("[password-reset] PROFILE_READ_FAILED");
  }
  return result;
}
