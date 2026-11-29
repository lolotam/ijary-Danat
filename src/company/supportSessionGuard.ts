import { getRequest } from "@tanstack/react-start/server";

import { CompanyContextError } from "@/company/errors";

/**
 * يفحص كائن الادعاءات بحثاً عن معرّف منتحل غير فارغ في جلسة الدعم.
 */
function hasImpersonatorClaim(claims: unknown): boolean {
  if (!claims || typeof claims !== "object") {
    return false;
  }
  const impersonator = (claims as { impersonator?: unknown }).impersonator;
  return typeof impersonator === "string" && impersonator.trim().length > 0;
}

/**
 * يقرأ رمز Bearer من الطلب النشط، أو يعيد null خارج سياق الطلب أو بدون ترويسة.
 *
 * One reader for the whole app: the platform guard, the support-session guard
 * and the recent-TOTP check all need the caller's token, and each one used to
 * re-implement the same header dance.
 */
export function readBearerTokenFromRequest(): string | null {
  let request: Request;
  try {
    request = getRequest();
  } catch {
    return null;
  }

  const header = request.headers.get("authorization") ?? request.headers.get("Authorization");
  if (!header || !header.toLowerCase().startsWith("bearer ")) {
    return null;
  }

  const token = header.slice("bearer ".length).trim();
  return token || null;
}

/**
 * يفك حمولة رمز Bearer ويعيد ادعاءاته، أو null إذا لم يكن الرمز قابلاً للفك.
 */
export function decodeBearerClaims(token: string): unknown {
  const payload = token.split(".")[1];
  if (!payload) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * يقرأ حمولة رمز Bearer من طلب HTTP النشط إن وُجد، أو يعيد null خارج سياق الطلب.
 *
 * `requireSupabaseAuth` sets `context.claims` to `data.user` from GoTrue, which
 * does not carry custom JWT claims like `impersonator`. Reading the Bearer
 * payload directly ensures the guard catches support-session tokens in production
 * while still allowing unit tests to pass raw claims directly.
 *
 * The payload is read WITHOUT verifying the signature, so this is safe only
 * for callers that already passed `requirePlatformAdmin` or `requireSupabaseAuth`
 * with the same header: those guards sent it through PostgREST or GoTrue and
 * the database answered for it, so a forged header never reaches this code.
 */
export function readBearerClaimsFromRequest(): unknown {
  const token = readBearerTokenFromRequest();
  if (!token) {
    return null;
  }
  return decodeBearerClaims(token);
}

/**
 * يتحقق مما إذا كانت الجلسة الحالية جلسة دعم فني (انتحال) عبر ادعاءات السياق أو رمز Bearer.
 */
export function isSupportSession(claims: unknown): boolean {
  return hasImpersonatorClaim(claims) || hasImpersonatorClaim(readBearerClaimsFromRequest());
}

/**
 * يرفض العملية الحساسة أثناء جلسة الدعم الفني برمز `SUPPORT_SESSION_FORBIDDEN`.
 *
 * Blocks password changes, user mutations, and payment-gateway credential
 * changes whenever the caller is acting inside a support impersonation session.
 */
export function assertNotSupportSession(claims: unknown): void {
  if (isSupportSession(claims)) {
    throw new CompanyContextError("SUPPORT_SESSION_FORBIDDEN", "SUPPORT_SESSION_FORBIDDEN");
  }
}
