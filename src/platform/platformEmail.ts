import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { sendWithResend } from "@/lib/providers/resend";
import { sendWithSmtp } from "@/lib/providers/smtp";
import { last4 } from "@/lib/secrets.server";

import { writePlatformAudit } from "./audit";
import { requirePlatformAdmin } from "./requirePlatformAdmin.server";

/*
 * إدارة بريد المنصة للمشرف العام: قراءة الإعدادات الحالية من البيئة (دون كشف أي سر)
 * وإرسال رسالة اختبار متزامنة مع حدّ 5 رسائل في الساعة وتدقيق كل محاولة.
 */

/** الحد الأقصى لرسائل الاختبار في الساعة لكل مشرف منصة. */
const TEST_EMAIL_HOURLY_LIMIT = 5;

/** مسار ويب هوك Resend الخاص بالمنصة. */
export const PLATFORM_RESEND_WEBHOOK_PATH = "/api/public/webhooks/resend-platform";

/** مزوّد بريد المنصة المهيّأ في البيئة. */
export type PlatformEmailProvider = "resend" | "smtp" | "none";

/** مخطّط إرسال بريد اختباري من لوحة المنصة. */
export const sendPlatformTestEmailSchema = z.object({
  to: z.string().trim().email(),
});

export type SendPlatformTestEmailInput = z.infer<typeof sendPlatformTestEmailSchema>;

/** إعدادات بريد المنصة للقراءة فقط (آخر 4 محارف فقط للأسرار). */
export interface PlatformEmailConfig {
  provider: PlatformEmailProvider;
  from: string | null;
  apiKeyLast4?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPassLast4?: string;
  webhookConfigured: boolean;
  webhookPath: string;
}

/**
 * يقرأ مزوّد بريد المنصة من متغير البيئة `PLATFORM_EMAIL_PROVIDER`.
 */
function readPlatformProvider(): PlatformEmailProvider {
  const raw = process.env.PLATFORM_EMAIL_PROVIDER?.trim();
  if (raw === "resend" || raw === "smtp") return raw;
  return "none";
}

/**
 * يزيل قيم الأسرار الفعلية وأي نمط سرّي من رسالة الخطأ قبل إعادتها أو تسجيلها.
 */
function sanitizePlatformEmailError(error: unknown): string {
  let raw = error instanceof Error ? error.message : String(error);
  const secrets = [
    process.env.RESEND_API_KEY?.trim(),
    process.env.SMTP_PASS?.trim(),
    process.env.PLATFORM_RESEND_WEBHOOK_SECRET?.trim(),
  ].filter((value): value is string => Boolean(value));

  for (const secret of secrets) {
    raw = raw.split(secret).join("[redacted]");
  }
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/re_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/whsec_[A-Za-z0-9+/=]+/g, "[redacted]");
}

/**
 * يبني محتوى رسالة الاختبار الثنائية اللغة لبريد المنصة.
 */
function buildPlatformTestEmail(): { subject: string; html: string; text: string } {
  const subject = "رسالة اختبار بريد المنصة — IJARY Platform Test Email";
  const text =
    "هذه رسالة اختبار من لوحة مشرف المنصة في إيجاري.\n\nThis is a test email from the IJARY platform admin panel.";
  const html = `<!doctype html>
<html lang="ar" dir="rtl">
<body style="font-family: Tahoma, Arial, sans-serif; line-height: 1.6; color: #1f2937; padding: 24px;">
  <p style="margin: 0 0 12px;">هذه رسالة اختبار من لوحة مشرف المنصة في إيجاري.</p>
  <p dir="ltr" style="margin: 0; color: #4b5563;">This is a test email from the IJARY platform admin panel.</p>
</body>
</html>`;
  return { subject, html, text };
}

/**
 * يعيد إعدادات بريد المنصة من البيئة بعد التحقق من صلاحية مشرف المنصة، دون أي سرّ كامل.
 */
export async function getPlatformEmailConfig(): Promise<PlatformEmailConfig> {
  await requirePlatformAdmin();

  const provider = readPlatformProvider();
  const from = process.env.PLATFORM_EMAIL_FROM?.trim() || null;
  const webhookConfigured = Boolean(process.env.PLATFORM_RESEND_WEBHOOK_SECRET?.trim());

  if (provider === "resend") {
    const apiKey = process.env.RESEND_API_KEY?.trim() || "";
    const apiKeyLast4 = apiKey ? last4(apiKey) || undefined : undefined;
    return {
      provider,
      from,
      ...(apiKeyLast4 ? { apiKeyLast4 } : {}),
      webhookConfigured,
      webhookPath: PLATFORM_RESEND_WEBHOOK_PATH,
    };
  }

  if (provider === "smtp") {
    const smtpHost = process.env.SMTP_HOST?.trim() || undefined;
    const portRaw = process.env.SMTP_PORT?.trim();
    const portParsed = portRaw ? Number(portRaw) : undefined;
    const smtpPort =
      portParsed !== undefined && Number.isFinite(portParsed) ? portParsed : undefined;
    const smtpUser = process.env.SMTP_USER?.trim() || undefined;
    const smtpPass = process.env.SMTP_PASS?.trim() || "";
    const smtpPassLast4 = smtpPass ? last4(smtpPass) || undefined : undefined;

    return {
      provider,
      from,
      ...(smtpHost ? { smtpHost } : {}),
      ...(smtpPort !== undefined ? { smtpPort } : {}),
      ...(smtpUser ? { smtpUser } : {}),
      ...(smtpPassLast4 ? { smtpPassLast4 } : {}),
      webhookConfigured,
      webhookPath: PLATFORM_RESEND_WEBHOOK_PATH,
    };
  }

  return {
    provider: "none",
    from,
    webhookConfigured,
    webhookPath: PLATFORM_RESEND_WEBHOOK_PATH,
  };
}

/** نتيجة إرسال بريد عبر مُرسِل المنصة؛ رسالة الخطأ منقّاة من الأسرار. */
export type PlatformEmailDelivery =
  | { ok: true }
  | { ok: false; code: "not_configured" | "send_failed"; message: string };

/**
 * يرسل بريداً واحداً عبر مُرسِل المنصة المهيّأ في البيئة (Resend أو SMTP).
 *
 * Shared by the test email and the super admin password reset code, so both
 * read the same environment and scrub the same secrets from a failure.
 */
export async function deliverPlatformEmail(message: {
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<PlatformEmailDelivery> {
  const provider = readPlatformProvider();
  const from = process.env.PLATFORM_EMAIL_FROM?.trim() || "";
  if (provider === "none" || !from) {
    return {
      ok: false,
      code: "not_configured",
      message: "Platform email sender is not configured.",
    };
  }
  const request = {
    from,
    to: [message.to],
    subject: message.subject,
    body: message.html,
    text: message.text,
  };
  try {
    if (provider === "resend") {
      await sendWithResend({ ...request, config: { secret_env: "RESEND_API_KEY" } });
    } else {
      await sendWithSmtp({
        ...request,
        config: {
          host_env: "SMTP_HOST",
          port_env: "SMTP_PORT",
          user_env: "SMTP_USER",
          secret_env: "SMTP_PASS",
        },
      });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, code: "send_failed", message: sanitizePlatformEmailError(error) };
  }
}

/**
 * يرسل رسالة اختبار متزامنة عبر مُرسِل المنصة فقط، بحد 5 رسائل في الساعة لكل مشرف،
 * ويكتب سجل تدقيق في كلتا الحالتين (النجاح والفشل).
 */
export async function sendPlatformTestEmail(
  input: SendPlatformTestEmailInput,
): Promise<{ ok: boolean; error?: string }> {
  const { userId: actorId } = await requirePlatformAdmin();
  const { to } = sendPlatformTestEmailSchema.parse(input);

  // Count and reservation run in one locked transaction, so a burst of
  // concurrent requests cannot all pass the hourly limit.
  const { error: reserveError } = await supabaseAdmin.rpc("reserve_platform_email_test", {
    p_actor_id: actorId,
    p_to: to,
    p_limit: TEST_EMAIL_HOURLY_LIMIT,
  });
  if (reserveError) {
    if (reserveError.message.includes("EMAIL_TEST_RATE_LIMITED")) {
      throw new Error("EMAIL_TEST_RATE_LIMITED");
    }
    throw new Error(`Platform email rate limit reservation failed: ${reserveError.message}`);
  }

  const provider = readPlatformProvider();
  const delivery = await deliverPlatformEmail({ to, ...buildPlatformTestEmail() });
  const ok = delivery.ok;
  const errorCode = delivery.ok ? undefined : delivery.code;
  const errorMessage = delivery.ok ? undefined : delivery.message;

  await writePlatformAudit({
    action: "platform.email.test",
    entity: "platform_email",
    entityId: provider,
    actorId,
    after: {
      to,
      provider,
      ok,
      // Only a code is audited: provider error text can echo hosts or
      // credentials, and audit rows are kept forever.
      ...(errorCode ? { error_code: errorCode } : {}),
    },
  });

  return ok ? { ok: true } : { ok: false, error: errorMessage };
}
