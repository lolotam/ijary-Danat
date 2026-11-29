import type { SupabaseClient } from "@supabase/supabase-js";

import { resolveEmailSender } from "@/fns/emailSender.server";
import type { WhatsAppResetRoute } from "@/fns/passwordResetDestinations.server";
import { brandNameFor, emailLogoFor } from "@/fns/publicBranding";
import { readPublicBranding } from "@/fns/publicBranding.server";
import type { Database, LocaleCode } from "@/integrations/supabase/database.types";
import { applyEmailLogo } from "@/lib/emailLogo";
import {
  passwordResetCodeEmail,
  passwordResetCodeWhatsApp,
  RESET_CODE_TTL_MINUTES,
} from "@/lib/passwordResetCodeTemplates";
import { resolveEvolutionCredentials, sendWithEvolution } from "@/lib/providers/evolution";
import { sendWithResend } from "@/lib/providers/resend";
import { sendWithSmtp } from "@/lib/providers/smtp";
import { requiredEnv, toInternationalDigits } from "@/lib/providers/types";
import { resolveMetaBinding } from "@/lib/providers/whatsappTemplateBinding";
import { sendWithWhatsApp } from "@/lib/providers/whatsapp";

/**
 * إرسال رمز الاستعادة مباشرةً وبشكل متزامن عبر مُرسِل الشركة، دون صفّ إشعار (spec B6).
 *
 * The outbox would persist the message body, and with it the code, in
 * `notifications.body`. These senders build the message in memory, hand it to
 * the provider and drop it, so the plaintext code lives only for the length of
 * one request. Errors they throw have the code scrubbed (`redactResetCode`)
 * because a provider error can echo the request it rejected.
 */

/** ما يحلّ محل الرمز في أي رسالة خطأ قبل تسجيلها. */
const REDACTED_CODE = "[code]";

/** مدخلات إرسال الرمز. */
export interface ResetCodeDelivery {
  to: string;
  locale: LocaleCode;
  code: string;
}

/**
 * يزيل الرمز من نص رسالة خطأ قبل تسجيلها أو إعادة رميها.
 */
export function redactResetCode(message: string, code: string): string {
  return code ? message.split(code).join(REDACTED_CODE) : message;
}

/**
 * يعيد رمي خطأ الإرسال بعد حجب الرمز من رسالته.
 */
function scrubbed(error: unknown, code: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactResetCode(message, code));
}

/**
 * يرسل بريد رمز الاستعادة عبر مُرسِل الشركة المحسوم، مع شعارها واسمها.
 *
 * Tries the resolved providers in order, like the notification dispatcher's
 * fallback, so a company whose primary provider is down still reaches its
 * user through the secondary one.
 */
export async function sendResetCodeEmail(
  companyId: string,
  delivery: ResetCodeDelivery,
): Promise<void> {
  const locale = delivery.locale === "en" ? "en" : "ar";
  const sender = await resolveEmailSender({ companyId, locale });
  if (!sender.providers.length) throw new Error("No email sender is available.");

  const branding = await readPublicBranding();
  const senderName = brandNameFor(branding, locale);
  const message = passwordResetCodeEmail({ locale, senderName, code: delivery.code });
  const body = applyEmailLogo(message.html, emailLogoFor(branding), senderName);

  let lastError: unknown = null;
  for (const provider of sender.providers) {
    const request = {
      config: provider.config,
      from: provider.from,
      to: [delivery.to],
      subject: message.subject,
      body,
      text: message.text,
      ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
    };
    try {
      if (provider.provider === "resend") await sendWithResend(request);
      else await sendWithSmtp(request);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw scrubbed(lastError, delivery.code);
}

/**
 * يحجز رسالة واتساب واحدة من حصة الشركة الشهرية قبل استبدال رمز الطلب، ويعيد الشهر
 * الذي حُسبت عليه (YYYY-MM-DD)، أو null إن نفدت.
 *
 * Reserved BEFORE the new code's hash replaces the old one: a refused quota
 * then takes the skipped-send path and the code already delivered keeps
 * working. A send that fails after the reservation stays counted because the
 * provider may have delivered it. The month returned is what a refund must
 * name. A database error throws a fixed code, never the DB text.
 */
export async function reserveResetWhatsAppQuota(
  db: SupabaseClient<Database>,
): Promise<string | null> {
  const quota = await db.rpc("reserve_reset_whatsapp_quota");
  if (quota.error) {
    throw new Error("reserve_reset_whatsapp_quota failed: WHATSAPP_QUOTA_CHECK_FAILED");
  }
  return quota.data ?? null;
}

/**
 * يعيد رسالة واتساب محجوزة إلى حصة الشهر الذي حُجزت عليه، حين لا يُرسل الطلب شيئاً.
 *
 * `month` is what `reserveResetWhatsAppQuota` returned: the refund may run
 * after midnight, so it never uses the current month. Best effort: the reset
 * answer never depends on it, so a failure is logged with a fixed code only
 * and that month keeps one message too many.
 */
export async function refundResetWhatsAppQuota(
  db: SupabaseClient<Database>,
  month: string,
): Promise<void> {
  try {
    const refunded = await db.rpc("refund_whatsapp_quota", { p_month: month });
    if (!refunded.error) return;
  } catch {
    // Reported below with the same fixed code.
  }
  console.error("[password-reset] WHATSAPP_QUOTA_REFUND_FAILED");
}

/**
 * يجهّز رسالة رمز الاستعادة على واتساب لمزوّد الشركة المفعّل، ويعيد دالة ترسلها.
 *
 * Everything that can fail before the provider is contacted fails here: the
 * recipient number, the provider credentials and endpoint, and the Cloud
 * template binding, which must carry the code. So the caller prepares the
 * message before it reserves the month's quota (`reserveResetWhatsAppQuota`)
 * and replaces the stored hash, and a message that never left costs nothing
 * and keeps a code already delivered. Errors from either step have the code
 * scrubbed.
 */
export function prepareResetCodeWhatsApp(
  route: WhatsAppResetRoute,
  delivery: ResetCodeDelivery & { senderName: string },
): () => Promise<void> {
  const locale = delivery.locale === "en" ? "en" : "ar";
  try {
    preflightWhatsAppRoute(route, delivery.to);
  } catch (error) {
    throw scrubbed(error, delivery.code);
  }
  if (route.provider === "evolution_api") {
    const body = passwordResetCodeWhatsApp({
      locale,
      senderName: delivery.senderName,
      code: delivery.code,
    });
    return scrubbing(delivery.code, () =>
      sendWithEvolution(
        { config: route.config, from: route.from, body, to: delivery.to },
        route.instanceName,
      ),
    );
  }
  const binding = resolveMetaBinding(
    route.mapping,
    {
      code: delivery.code,
      company_name: delivery.senderName,
      minutes: String(RESET_CODE_TTL_MINUTES),
    },
    locale,
  );
  if (!binding.ok) throw scrubbed(new Error(binding.reason), delivery.code);
  const template = binding.value;
  return scrubbing(delivery.code, () =>
    sendWithWhatsApp({ config: route.config, from: route.from, template, to: delivery.to }),
  );
}

/**
 * يتحقق محلياً من رقم المستلم وإعداد المزوّد وربط قالب Cloud قبل أي حجز، ويرمي عند الخلل.
 *
 * The same checks the provider senders run first (`requiredEnv`,
 * `resolveEvolutionCredentials`, `toInternationalDigits`), so a send that
 * passes them can only fail at the provider. A Cloud mapping without the
 * `code` parameter would deliver a reset message with no code in it.
 */
function preflightWhatsAppRoute(route: WhatsAppResetRoute, to: string): void {
  toInternationalDigits(to);
  if (route.provider === "evolution_api") {
    resolveEvolutionCredentials(route.config);
    return;
  }
  requiredEnv(route.config, "phone_number_id_env");
  requiredEnv(route.config, "secret_env");
  if (
    route.mapping.provider_template_name &&
    !route.mapping.provider_param_keys?.includes("code")
  ) {
    throw new Error("The reset WhatsApp template does not carry the code parameter.");
  }
}

/**
 * يغلّف إرسالاً بحيث يُعاد رمي خطئه بعد حجب الرمز من رسالته.
 */
function scrubbing(code: string, send: () => Promise<unknown>): () => Promise<void> {
  return async () => {
    try {
      await send();
    } catch (error) {
      throw scrubbed(error, code);
    }
  };
}
