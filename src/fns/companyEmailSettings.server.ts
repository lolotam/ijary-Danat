import { companyClient } from "@/company/companyClient.server";
import type {
  SaveCompanyEmailSettingsInput,
  SendCompanyTestEmailInput,
} from "@/fns/companyEmailSettings";
import {
  EMAIL_SECRET_NAMES,
  isPlatformEmailAvailable,
  resolveEmailSender,
} from "@/fns/emailSender.server";
import { RESEND_WEBHOOK_SECRET_NAME } from "@/fns/emailSenderStatus";
import { encodeByteaHex } from "@/gateways/connectionStore.server";
import type { Json } from "@/integrations/supabase/database.types";
import { sendWithResend } from "@/lib/providers/resend";
import { DECRYPTED_SECRET_KEY } from "@/lib/providers/types";
import { sendWithSmtp } from "@/lib/providers/smtp";
import { resolveSafeSmtpAddress, SMTP_HOST_FORBIDDEN } from "@/lib/providers/smtpHostGuard.server";
import { encryptSecret, last4 } from "@/lib/secrets.server";

/*
 * منطق الخادم لحفظ إعدادات إرسال البريد للشركة وإرسال رسالة الاختبار (الترحيل 344).
 *
 * Secrets are encrypted in Node and persisted atomically via
 * `save_company_email_settings`, which carries forward unchanged secrets when
 * a field is left blank and never returns ciphertext or plaintext.
 */

/** الحد الأقصى لرسائل الاختبار في الساعة لكل شركة. */
const TEST_EMAIL_HOURLY_LIMIT = 5;

interface EncryptedSecretRpcItem {
  name: string;
  ciphertext: string;
  iv: string;
  auth_tag: string;
  key_version: number;
  last4: string;
}

/**
 * يشفّر سرّاً واحداً ويجهّزه بصيغة `bytea` السداسية عشرياً لدالة RPC.
 */
function buildEncryptedSecretItem(name: string, plain: string): EncryptedSecretRpcItem {
  const encrypted = encryptSecret(plain);
  return {
    name,
    ciphertext: encodeByteaHex(encrypted.ciphertext),
    iv: encodeByteaHex(encrypted.iv),
    auth_tag: encodeByteaHex(encrypted.authTag),
    key_version: encrypted.keyVersion,
    last4: last4(plain),
  };
}

/**
 * يقرأ أسماء الأسرار المحفوظة حالياً لصف مزوّد بريد عند إصداره الحالي.
 */
async function existingSecretNames(
  companyId: string,
  provider: "resend" | "smtp",
): Promise<Set<string>> {
  const db = companyClient(companyId);
  const { data: row, error: rowError } = await db
    .from("provider_configs")
    .select("id, secrets_version")
    .eq("provider", provider)
    .maybeSingle();
  if (rowError) throw new Error(`Failed to read provider config: ${rowError.message}`);
  if (!row || (row.secrets_version ?? 0) <= 0) return new Set();

  const { data: secrets, error: secretsError } = await db
    .from("company_secrets")
    .select("name")
    .eq("owner_kind", "email")
    .eq("owner_id", row.id)
    .eq("version", row.secrets_version);
  if (secretsError) throw new Error(`Failed to read stored secret names: ${secretsError.message}`);
  return new Set((secrets ?? []).map((s) => s.name));
}

/** ما يُرسل إلى دالة الحفظ لخيار واحد: المُرسِل، والإعداد، والأسرار المتغيّرة. */
interface EmailOptionPayload {
  fromEmail: string | null;
  config: Json;
  secrets: EncryptedSecretRpcItem[];
}

/**
 * يعيد السر كما كتبه المستخدم، أو سلسلة فارغة إن تُرك الحقل فارغاً أو مسافات فقط.
 *
 * The value itself is never trimmed: an SMTP password may legitimately start or
 * end with a space, and trimming would store a credential that never works.
 */
function suppliedSecret(value: string | undefined): string {
  return value && value.trim() ? value : "";
}

/**
 * يرفض الحفظ الأول لخيار خاص إن نقص سرّ مطلوب ولم يكن محفوظاً من قبل.
 */
function requireSecret(supplied: string, stored: Set<string>, name: string, label: string): void {
  if (!supplied && !stored.has(name)) {
    throw new Error(`EMAIL_SECRET_REQUIRED: ${label} is required on first setup.`);
  }
}

/**
 * يجهّز حمولة خيار Resend الخاص: المفتاح وسرّ الويب هوك المشفّران إن تغيّرا.
 */
async function resendPayload(
  companyId: string,
  input: Extract<SaveCompanyEmailSettingsInput, { option: "resend" }>,
): Promise<EmailOptionPayload> {
  const apiKey = suppliedSecret(input.apiKey);
  const webhookSecret = suppliedSecret(input.webhookSecret);
  const stored = await existingSecretNames(companyId, "resend");
  requireSecret(apiKey, stored, EMAIL_SECRET_NAMES.resend, "Resend API key");
  requireSecret(webhookSecret, stored, RESEND_WEBHOOK_SECRET_NAME, "Resend webhook secret");

  const secrets: EncryptedSecretRpcItem[] = [];
  if (apiKey) secrets.push(buildEncryptedSecretItem(EMAIL_SECRET_NAMES.resend, apiKey));
  if (webhookSecret) {
    secrets.push(buildEncryptedSecretItem(RESEND_WEBHOOK_SECRET_NAME, webhookSecret));
  }
  return { fromEmail: input.fromEmail.trim(), config: {}, secrets };
}

/**
 * يجهّز حمولة خيار SMTP الخاص: بيانات الخادم وكلمة المرور المشفّرة إن تغيّرت.
 */
async function smtpPayload(
  companyId: string,
  input: Extract<SaveCompanyEmailSettingsInput, { option: "smtp" }>,
): Promise<EmailOptionPayload> {
  const password = suppliedSecret(input.password);
  const stored = await existingSecretNames(companyId, "smtp");
  requireSecret(password, stored, EMAIL_SECRET_NAMES.smtp, "SMTP password");
  const host = input.host.trim();
  // Refused at save as well as at connect, so a forbidden host is never stored.
  await resolveSafeSmtpAddress(host, input.port);

  return {
    fromEmail: input.fromEmail.trim(),
    config: { host, port: String(input.port), user: input.user.trim() },
    secrets: password ? [buildEncryptedSecretItem(EMAIL_SECRET_NAMES.smtp, password)] : [],
  };
}

/**
 * يحفظ خيار إرسال البريد للشركة ومزوّدها وأسرارها المشفّرة في معاملة واحدة.
 *
 * First save of an own option must supply all required secrets; subsequent
 * saves may omit a secret to copy the stored one forward inside the RPC.
 */
export async function saveCompanyEmailSettingsForCompany(
  companyId: string,
  actorId: string,
  input: SaveCompanyEmailSettingsInput,
): Promise<{ option: "platform" | "resend" | "smtp"; secretsVersion: number }> {
  // Switching to an unavailable platform sender would disable the working
  // own provider and leave the company with no sender at all.
  if (input.option === "platform" && !isPlatformEmailAvailable()) {
    throw new Error("PLATFORM_EMAIL_UNAVAILABLE");
  }
  const db = companyClient(companyId);
  const payload: EmailOptionPayload =
    input.option === "resend"
      ? await resendPayload(companyId, input)
      : input.option === "smtp"
        ? await smtpPayload(companyId, input)
        : { fromEmail: null, config: {}, secrets: [] };

  const { data, error } = await db.rpc("save_company_email_settings", {
    p_option: input.option,
    p_from_email: payload.fromEmail,
    p_config: payload.config,
    p_secrets: payload.secrets as unknown as Json,
    p_actor_id: actorId,
  });

  if (error) throw new Error(`Failed to save email settings: ${error.message}`);
  const result = (data ?? {}) as { option?: string; secrets_version?: number };
  return {
    option: input.option,
    secretsVersion: Number(result.secrets_version ?? 0),
  };
}

/**
 * يحوّل فشل اختبار SMTP إلى رمز ثابت بدل نص مكتبة الاتصال.
 *
 * The raw nodemailer text (ECONNREFUSED vs timeout vs banner) tells a caller
 * whether something answers at a host and port, which turns the test button
 * into a port scanner; a fixed code keeps only what the admin can act on.
 */
function smtpTestFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const code = (error as { code?: unknown } | null)?.code;
  if (message.startsWith(SMTP_HOST_FORBIDDEN)) return SMTP_HOST_FORBIDDEN;
  if (code === "EAUTH") return "EMAIL_TEST_AUTH_FAILED";
  return "EMAIL_TEST_FAILED";
}

/**
 * يجمع قيم الأسرار الفعلية التي يحملها إعداد المزوّد، لتُحذف من أي رسالة خطأ.
 *
 * Pattern redaction alone misses an SMTP password (no fixed prefix), and some
 * SMTP libraries echo the AUTH exchange into their error text.
 */
function secretValuesOf(config: unknown): string[] {
  const values: string[] = [];
  const record = (config ?? {}) as Record<string, unknown>;
  const decrypted = record[DECRYPTED_SECRET_KEY];
  if (typeof decrypted === "string" && decrypted.length > 0) values.push(decrypted);
  const envName = record.secret_env;
  const fromEnv = typeof envName === "string" ? process.env[envName] : undefined;
  if (fromEnv) values.push(fromEnv);
  return values;
}

/**
 * يزيل الأسرار المعروفة وأي نمط قد يشبه سرّاً من رسالة الخطأ قبل إعادتها إلى المتصفح.
 */
function sanitizeTestEmailError(error: unknown, secrets: string[]): string {
  let raw = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) raw = raw.split(secret).join("[redacted]");
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/re_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/whsec_[A-Za-z0-9+/=]+/g, "[redacted]");
}

/**
 * يبني رسالة الاختبار الثنائية اللغة (عربي / إنجليزي).
 */
function buildTestEmailHtml(): { subject: string; html: string; text: string } {
  const subject = "رسالة اختبار البريد — IJARY Test Email";
  const text =
    "هذه رسالة اختبار من إعدادات البريد في إيجاري. تم التحقق من إعدادات الإرسال بنجاح.\n\nThis is a test email from IJARY email settings. Your sending configuration works.";
  const html = `<!doctype html>
<html lang="ar" dir="rtl">
<body style="font-family: Tahoma, Arial, sans-serif; line-height: 1.6; color: #1f2937; padding: 24px;">
  <p style="margin: 0 0 12px;">هذه رسالة اختبار من إعدادات البريد في إيجاري. تم التحقق من إعدادات الإرسال بنجاح.</p>
  <p dir="ltr" style="margin: 0; color: #4b5563;">This is a test email from IJARY email settings. Your sending configuration works.</p>
</body>
</html>`;
  return { subject, html, text };
}

/**
 * يرسل رسالة اختبار متزامنة عبر خيار البريد المحفوظ للشركة، مع حدّ 5 رسائل في الساعة وتدقيق كل محاولة.
 */
export async function sendCompanyTestEmailForCompany(
  companyId: string,
  actorId: string,
  input: SendCompanyTestEmailInput,
): Promise<{ ok: boolean; error?: string }> {
  const db = companyClient(companyId);
  const sender = await resolveEmailSender({ companyId, locale: "ar" });
  const provider = sender.providers[0];

  // Count and reservation run in one locked transaction, so a burst of
  // concurrent requests cannot all pass the hourly limit.
  const { error: reserveError } = await db.rpc("reserve_company_email_test", {
    p_to: input.to,
    p_option: sender.option,
    p_limit: TEST_EMAIL_HOURLY_LIMIT,
  });
  if (reserveError) {
    if (reserveError.message.includes("EMAIL_TEST_RATE_LIMITED")) {
      throw new Error("EMAIL_TEST_RATE_LIMITED");
    }
    throw new Error(`Rate limit reservation failed: ${reserveError.message}`);
  }

  let ok = false;
  let errorMessage: string | undefined;

  if (!provider || sender.mode === "none") {
    errorMessage = sender.reason ?? "Email sender is not configured.";
  } else {
    const content = buildTestEmailHtml();
    try {
      const message = {
        config: provider.config,
        from: provider.from,
        to: [input.to],
        subject: content.subject,
        body: content.html,
        text: content.text,
        ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
      };
      if (provider.provider === "resend") {
        await sendWithResend(message);
      } else {
        await sendWithSmtp(message);
      }
      ok = true;
    } catch (error) {
      errorMessage =
        provider.provider === "smtp"
          ? smtpTestFailureCode(error)
          : sanitizeTestEmailError(error, secretValuesOf(provider.config));
    }
  }

  const { error: auditError } = await db.rpc("write_audit", {
    p_action: "email_settings.test",
    p_entity_type: "company",
    p_entity_id: companyId,
    p_before: null,
    p_after: { to: input.to, option: sender.option, ok },
    p_result: ok ? "success" : "failure",
    p_error_code: ok ? null : "EMAIL_TEST_FAILED",
    p_actor_id: actorId,
  });
  if (auditError) throw new Error(`Audit log write failed: ${auditError.message}`);

  return ok ? { ok: true } : { ok: false, error: errorMessage };
}
