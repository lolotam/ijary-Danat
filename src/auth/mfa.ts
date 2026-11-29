import type { Factor } from "@supabase/supabase-js";

import { supabase } from "@/integrations/supabase/client";

/**
 * التحقق بخطوتين (TOTP) عبر GoTrue MFA: القرارات النقية والاستدعاءات المشتركة.
 *
 * One module for every panel: the super admin's mandatory second factor, and
 * the optional one company staff and renters switch on from their account
 * page. The decisions are pure functions so they can be tested without a
 * browser; the calls are thin wrappers that throw on any GoTrue error, so a
 * caller never mistakes a failed call for an empty answer.
 */

/** الاسم الظاهر للعامل في تطبيق المصادقة. */
export const TOTP_FRIENDLY_NAME = "IJARY";

/** بيانات تسجيل عامل جديد كما تُعرض للمستخدم مرة واحدة. */
export interface TotpEnrollment {
  factorId: string;
  secret: string;
  qrCode: string;
}

/** عوامل TOTP للمستخدم مقسومة إلى المؤكَّد وبقايا التسجيلات غير المكتملة. */
export interface TotpFactors {
  verified: Factor[];
  unverified: Factor[];
}

/** قرار بوابة العامل الثاني للوحة الشركة وبوابة المستأجر. */
export type SecondFactorGate = "pass" | "challenge";

/** نتيجة فحص بوابة العامل الثاني ومؤشر امتلاك عامل مؤكَّد. */
export interface SecondFactorGateStatus {
  gate: SecondFactorGate;
  hasVerifiedFactor: boolean;
}

/** مدخلات قرار البوابة. */
export interface SecondFactorGateInput {
  currentLevel: string | null;
  nextLevel: string | null;
  supportSession: boolean;
}

/**
 * يطبّع الرمز المكتوب ويعيده إن كان ستة أرقام، وإلا null.
 *
 * Authenticator apps often show the code as "123 456", and a pasted code can
 * carry spaces, so whitespace is dropped before the check.
 */
export function parseTotpCode(raw: string): string | null {
  const code = raw.replace(/\s+/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

/**
 * يقسم عوامل المستخدم إلى عوامل TOTP مؤكَّدة وغير مؤكَّدة، ويتجاهل غيرها.
 */
export function splitTotpFactors(factors: readonly Factor[]): TotpFactors {
  const totp = factors.filter((factor) => factor.factor_type === "totp");
  return {
    verified: totp.filter((factor) => factor.status === "verified"),
    unverified: totp.filter((factor) => factor.status !== "verified"),
  };
}

/**
 * يقرّر هل تحتاج الجلسة إلى رمز العامل الثاني قبل فتح اللوحة.
 *
 * GoTrue reports `nextLevel: "aal2"` once the account owns a verified factor;
 * a session still at `aal1` must then pass the challenge. A support session is
 * the exception: the super admin opening it already passed their own second
 * factor to start it, and its token is minted at `aal1` on purpose — asking
 * them for the staff member's code would make support impossible.
 */
export function resolveSecondFactorGate(input: SecondFactorGateInput): SecondFactorGate {
  if (input.supportSession) return "pass";
  if (input.nextLevel === "aal2" && input.currentLevel !== "aal2") return "challenge";
  return "pass";
}

/**
 * يعرف من رمز الجلسة هل هي جلسة دعم فتحها مشرف المنصة.
 *
 * Only reads the payload of a token the server signed; it grants nothing. The
 * `impersonation_session` claim matches the SQL exemption in
 * `current_company_id()` (validated server-side against
 * `public.impersonation_sessions`) and cannot be added client-side without
 * breaking the signature.
 */
export function isSupportSessionToken(accessToken: string | null | undefined): boolean {
  const payload = accessToken?.split(".")[1];
  if (!payload) return false;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { impersonation_session?: unknown };
    return (
      typeof claims.impersonation_session === "string" && claims.impersonation_session.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * يقرأ عوامل TOTP للمستخدم الحالي من GoTrue.
 */
export async function listTotpFactors(): Promise<TotpFactors> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw error;
  return splitTotpFactors(data?.all ?? []);
}

/**
 * يحذف بقايا تسجيلات لم تُؤكَّد، فلا يتعارض اسمها مع تسجيل جديد.
 *
 * GoTrue refuses a second factor with the same friendly name, so a QR code
 * shown and abandoned earlier would block every later attempt.
 */
export async function discardUnverifiedTotp(unverified: readonly Factor[]): Promise<void> {
  for (const factor of unverified) {
    const { error } = await supabase.auth.mfa.unenroll({ factorId: factor.id });
    if (error) throw error;
  }
}

/**
 * يبدأ تسجيل عامل TOTP جديد ويعيد رمز QR والسر لعرضهما مرة واحدة.
 */
export async function enrollTotp(): Promise<TotpEnrollment> {
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: TOTP_FRIENDLY_NAME,
  });
  if (error || !data?.totp) {
    throw error ?? new Error("MFA enrollment returned no TOTP secret");
  }
  return { factorId: data.id, secret: data.totp.secret, qrCode: data.totp.qr_code };
}

/**
 * يتحقق من رمز العامل؛ النجاح يرفع الجلسة إلى مستوى `aal2`.
 *
 * Used for the first code of a new factor, for the sign-in challenge, and as
 * the fresh proof required before a factor is removed.
 */
export async function verifyTotpCode(factorId: string, code: string): Promise<void> {
  const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({
    factorId,
  });
  if (challengeError || !challenge?.id) {
    throw challengeError ?? new Error("MFA challenge returned no id");
  }
  const { error: verifyError } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code,
  });
  if (verifyError) throw verifyError;
}

/**
 * يميّز خطأ "الرمز غير صحيح" عن بقية أعطال GoTrue.
 *
 * Only two shapes count: GoTrue's machine-readable `mfa_verification_failed`,
 * and its "Invalid TOTP code entered" message. Everything else must not be
 * shown to the admin as "your code was wrong", because the code was never the
 * problem — an expired OTP is not a wrong code, and a generic "Invalid
 * Refresh Token" has nothing to do with the authenticator app.
 */
export function isInvalidTotpCodeError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const { message, code } = error as { message?: unknown; code?: unknown };
  if (typeof code === "string" && code.toLowerCase() === "mfa_verification_failed") {
    return true;
  }

  const text = typeof message === "string" ? message.toLowerCase() : "";
  return text.includes("invalid totp code");
}

/**
 * يتحقق من رمز TOTP عبر `challengeAndVerify` باستخدام أول عامل مؤكَّد للمستخدم الحالي.
 *
 * Used by settings flows that lift an `aal1` or idle `aal2` session's `amr`
 * timestamp immediately before a sensitive server action.
 */
export async function challengeAndVerifyCurrentTotp(code: string): Promise<void> {
  const { verified } = await listTotpFactors();
  const factor = verified[0];
  if (!factor) {
    throw new Error("NO_VERIFIED_FACTOR");
  }
  const { error } = await supabase.auth.mfa.challengeAndVerify({
    factorId: factor.id,
    code,
  });
  if (error) throw error;
}

/**
 * يتحقق من رمز جديد ثم يحذف العامل، فلا يُعطَّل التحقق بخطوتين بجلسة مسروقة وحدها.
 *
 * GoTrue only removes a verified factor from an `aal2` session; verifying
 * first both satisfies that and proves the person still holds the device.
 */
export async function disableTotpFactor(factorId: string, code: string): Promise<void> {
  await verifyTotpCode(factorId, code);
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw error;
}

/**
 * يحسب قرار البوابة للجلسة الحالية من مستوى التحقق الذي يعلنه GoTrue.
 */
export async function currentSecondFactorGate(): Promise<SecondFactorGateStatus> {
  const [{ data: level, error }, { data: sessionData }] = await Promise.all([
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
    supabase.auth.getSession(),
  ]);
  if (error) throw error;
  const nextLevel = level?.nextLevel ?? null;
  return {
    gate: resolveSecondFactorGate({
      currentLevel: level?.currentLevel ?? null,
      nextLevel,
      supportSession: isSupportSessionToken(sessionData.session?.access_token),
    }),
    hasVerifiedFactor: nextLevel === "aal2",
  };
}
