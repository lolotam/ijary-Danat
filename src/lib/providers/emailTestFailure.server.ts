import type { EmailTestErrorCode } from "@/lib/emailTestErrors";
import { ResendRequestError } from "@/lib/providers/resend";
import { SMTP_HOST_FORBIDDEN } from "@/lib/providers/smtpHostGuard.server";
import { EMAIL_SENDER_NOT_CONFIGURED } from "@/lib/providers/types";

/*
 * المكان الوحيد الذي يحوّل فشل إرسال بريد الاختبار إلى رمز ثابت.
 *
 * Both the company test (`companyEmailSettings.server.ts`) and the platform
 * test (`platformEmail.ts`) call this, so the browser never receives provider
 * text and the two panels agree on what each failure means.
 */

/** نصوص أخطاء الإعداد التي تكتبها وحدات الإرسال المحلية قبل أي اتصال بالمزوّد. */
const NOT_CONFIGURED_MESSAGES = [
  "Resend sender address is not configured.",
  "SMTP host is not configured.",
  "Provider config is missing",
  "Provider secret environment variable",
  "A platform credential can only be sent to the platform's own endpoint.",
];

/**
 * يحوّل رفض Resend إلى رمز حسب حالة الاستجابة واسم الخطأ الآلي.
 *
 * Resend answers 401 for a missing key and 403 both for an invalid key
 * (`invalid_api_key` / `restricted_api_key`) and for an unverified sending
 * domain (`validation_error`), so the name decides between the two on 403.
 */
function resendFailureCode(error: ResendRequestError): EmailTestErrorCode {
  const name = error.providerName ?? "";
  if (error.status === 401 || name.includes("api_key")) return "EMAIL_TEST_AUTH_FAILED";
  if (error.status === 403 || name === "invalid_from_address") return "EMAIL_TEST_SENDER_REJECTED";
  if (error.status === 429) return "EMAIL_TEST_RATE_LIMITED";
  return "EMAIL_TEST_PROVIDER_ERROR";
}

/**
 * يحوّل فشل اتصال SMTP إلى رمز ثابت بدل نص مكتبة الاتصال.
 *
 * The raw nodemailer text (ECONNREFUSED vs timeout vs banner) tells a caller
 * whether something answers at a host and port, which turns the test button
 * into a port scanner; a fixed code keeps only what the admin can act on.
 */
function smtpFailureCode(error: { code?: unknown }): EmailTestErrorCode {
  if (error.code === "EAUTH") return "EMAIL_TEST_AUTH_FAILED";
  if (error.code === "EENVELOPE") return "EMAIL_TEST_SENDER_REJECTED";
  return "EMAIL_TEST_PROVIDER_ERROR";
}

/**
 * يعيد رمز فشل بريد الاختبار الثابت لخطأ إرسال من Resend أو SMTP.
 */
export function emailTestFailureCode(error: unknown): EmailTestErrorCode {
  if (error instanceof ResendRequestError) return resendFailureCode(error);
  const record = (error ?? {}) as { code?: unknown };
  if (record.code === EMAIL_SENDER_NOT_CONFIGURED) return "EMAIL_TEST_NOT_CONFIGURED";
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith(SMTP_HOST_FORBIDDEN)) return "EMAIL_TEST_HOST_FORBIDDEN";
  if (NOT_CONFIGURED_MESSAGES.some((known) => message.startsWith(known))) {
    return "EMAIL_TEST_NOT_CONFIGURED";
  }
  return smtpFailureCode(record);
}
