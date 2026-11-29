import { readBearerClaimsFromRequest } from "@/company/supportSessionGuard";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/** أقصى عمر مقبول لتحقق TOTP الأخير بالثواني (5 دقائق). */
const RECENT_TOTP_MAX_AGE_SECONDS = 300;

/** فرق الساعة المقبول بالثواني بين خادمنا وGoTrue. */
const RECENT_TOTP_MAX_CLOCK_SKEW_SECONDS = 5;

interface PostgrestErrorLike {
  message: string;
}

interface PlatformAdminsMfaTable {
  select(columns: "mfa_enabled"): {
    eq(
      column: "user_id",
      value: string,
    ): {
      maybeSingle(): Promise<{
        data: { mfa_enabled: boolean } | null;
        error: PostgrestErrorLike | null;
      }>;
    };
  };
  update(values: { mfa_enabled: boolean }): {
    eq(column: "user_id", value: string): Promise<{ error: PostgrestErrorLike | null }>;
  };
}

interface AmrEntry {
  method?: unknown;
  timestamp?: unknown;
}

/**
 * يعيد مؤشر جدول `platform_admins` بواجهة محلية ضيقة تشمل `mfa_enabled`
 * دون تعديل ملف الأنواع المولَّد.
 */
function platformAdminsMfaTable(): PlatformAdminsMfaTable {
  return supabaseAdmin.from("platform_admins") as unknown as PlatformAdminsMfaTable;
}

/**
 * يقرأ حالة تفعيل التحقق بخطوتين (`mfa_enabled`) لصف مشرف المنصة.
 */
export async function readPlatformMfaEnabled(userId: string): Promise<boolean> {
  const { data, error } = await platformAdminsMfaTable()
    .select("mfa_enabled")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }
  return data?.mfa_enabled ?? true;
}

/**
 * يحدّث عمود `mfa_enabled` في صف مشرف المنصة عبر `service_role`.
 */
export async function writePlatformMfaEnabled(userId: string, enabled: boolean): Promise<void> {
  const { error } = await platformAdminsMfaTable()
    .update({ mfa_enabled: enabled })
    .eq("user_id", userId);

  if (error) {
    throw new Error(error.message);
  }
}

/**
 * يتحقق عبر GoTrue مما إذا كان لدى المشرف عامل TOTP مؤكَّد محفوظ.
 */
export async function hasVerifiedTotpFactor(userId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.auth.admin.mfa.listFactors({ userId });
  if (error) {
    throw new Error(error.message);
  }

  return Boolean(
    data?.factors?.some((factor) => factor.factor_type === "totp" && factor.status === "verified"),
  );
}

/**
 * يقرّر ما إذا كان على الجلسة إثبات حيازة العامل TOTP المؤكَّد قبل حذفه أو خفض حمايته.
 *
 * A verified factor is the owner's property: whoever wants it deleted — or
 * wants the panel to stop demanding a second factor — must prove they still
 * hold the authenticator app, through a TOTP verification in the last five
 * minutes. An account with no verified factor has nothing to prove: that is
 * the admin who lost the app and came back through a recovery code.
 */
export function isFactorOwnershipUnproven(hasVerifiedFactor: boolean): boolean {
  return hasVerifiedFactor && !hasRecentTotpVerification();
}

/**
 * يتحقق من وجود تحقق TOTP في ادعاء `amr` خلال آخر 5 دقائق.
 *
 * The client lifts the session with `challengeAndVerify` immediately before
 * calling `disablePlatformMfa` or `enablePlatformMfa`, so a stolen idle session
 * cannot toggle MFA on its own.
 *
 * The payload is read without a signature check, and that is safe here: the
 * very same `Authorization` header was already sent through PostgREST by
 * `requirePlatformAdmin()`, and the database answered for it.
 *
 * A timestamp far in the future is refused: GoTrue never issues one, so a
 * future stamp means a forged or broken claim, and accepting it would open a
 * window that never closes. A few seconds of clock drift is allowed, because
 * the two clocks are not the same machine.
 */
export function hasRecentTotpVerification(nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const claims = readBearerClaimsFromRequest();
  if (!claims || typeof claims !== "object") {
    return false;
  }

  const { amr } = claims as { amr?: unknown };
  if (!Array.isArray(amr)) {
    return false;
  }

  return amr.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { method, timestamp } = entry as AmrEntry;
    return (
      method === "totp" &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      // A few seconds of clock drift between the server and GoTrue is normal,
      // so a stamp slightly ahead of our clock is still a real verification.
      timestamp <= nowSeconds + RECENT_TOTP_MAX_CLOCK_SKEW_SECONDS &&
      nowSeconds - timestamp <= RECENT_TOTP_MAX_AGE_SECONDS
    );
  });
}
