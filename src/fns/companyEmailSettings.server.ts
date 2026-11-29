import { companyClient } from "@/company/companyClient.server";
import { requireIntegrationVisible } from "@/company/requireIntegration";
import { integrationKeyForProviderConfig } from "@/lib/integrationCatalog";
import type {
  SaveCompanyEmailSettingsInput,
  SendCompanyTestEmailInput,
} from "@/fns/companyEmailSettings";
import {
  EMAIL_SECRET_NAMES,
  EMAIL_SETTINGS_READ_FAILED,
  type EmailSettingsRevision,
  emailSettingsReadFailed,
  isPlatformEmailAvailable,
  readCompanySecret,
  readEmailSettingsRevision,
  resolveEmailSender,
} from "@/fns/emailSender.server";
import { RESEND_WEBHOOK_SECRET_NAME } from "@/fns/emailSenderStatus";
import { encodeByteaHex } from "@/gateways/connectionStore.server";
import type { Json } from "@/integrations/supabase/database.types";
import {
  emailRevisionKey,
  type CompanyEmailTestResult,
  type EmailTestErrorCode,
  type EmailTestRevision,
} from "@/lib/emailTestErrors";
import { emailTestFailureCode } from "@/lib/providers/emailTestFailure.server";
import { sendWithResend } from "@/lib/providers/resend";
import { EMAIL_SENDER_NOT_CONFIGURED } from "@/lib/providers/types";
import { sendWithSmtp } from "@/lib/providers/smtp";
import { resolveSafeSmtpAddresses } from "@/lib/providers/smtpHostGuard.server";
import { encryptSecret, last4, SecretsError } from "@/lib/secrets.server";
import { sameSvixSigningKey } from "@/lib/webhookSignature";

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

/** الأسرار المحفوظة لصف مزوّد بريد عند إصداره الحالي: أسماؤها، والصف وإصداره. */
interface StoredEmailSecrets {
  names: Set<string>;
  ownerId: string | null;
  version: number;
}

/**
 * يقرأ أسماء الأسرار المحفوظة حالياً لصف مزوّد بريد عند إصداره الحالي.
 */
async function existingSecrets(
  companyId: string,
  provider: "resend" | "smtp",
): Promise<StoredEmailSecrets> {
  const db = companyClient(companyId);
  const { data: row, error: rowError } = await db
    .from("provider_configs")
    .select("id, secrets_version")
    .eq("provider", provider)
    .maybeSingle();
  if (rowError) {
    throw emailSettingsReadFailed("EMAIL_SETTINGS_PROVIDER_READ_FAILED", companyId, rowError);
  }
  if (!row || (row.secrets_version ?? 0) <= 0) {
    return { names: new Set(), ownerId: null, version: 0 };
  }

  const { data: secrets, error: secretsError } = await db
    .from("company_secrets")
    .select("name")
    .eq("owner_kind", "email")
    .eq("owner_id", row.id)
    .eq("version", row.secrets_version);
  if (secretsError) {
    throw emailSettingsReadFailed(
      "EMAIL_SETTINGS_SECRET_NAMES_READ_FAILED",
      companyId,
      secretsError,
    );
  }
  return {
    names: new Set((secrets ?? []).map((s) => s.name)),
    ownerId: row.id,
    version: row.secrets_version,
  };
}

/** ما يُرسل إلى دالة الحفظ لخيار واحد: المُرسِل، والإعداد، والأسرار المتغيّرة. */
interface EmailOptionPayload {
  fromEmail: string | null;
  config: Json;
  secrets: EncryptedSecretRpcItem[];
  /** هل تغيّرت بايتات مفتاح توقيع الويب هوك فعلاً (وليس مجرد كتابته بشكل آخر). */
  webhookRotated: boolean;
}

/**
 * يرفض حفظاً بُني نموذجه على مراجعة لإعدادات البريد غير المحفوظة الآن.
 *
 * Runs before any stored credential is read, checked, decrypted or carried
 * forward, for every option: a form loaded before another admin's save would
 * otherwise pair its old host (or From) with the newer password, or undo
 * another admin's switch of sender. The RPC repeats the check under a lock on
 * the company row and both provider rows.
 */
async function assertFormRevision(
  companyId: string,
  expected: EmailSettingsRevision,
): Promise<void> {
  const current = await readEmailSettingsRevision(companyClient(companyId), companyId);
  const stale =
    current.option !== expected.option ||
    current.resend !== expected.resend ||
    current.smtp !== expected.smtp;
  if (stale) throw new Error("EMAIL_SETTINGS_CONFLICT");
}

/**
 * يرفض الحفظ إن تغيّر إصدار صف المزوّد بين فحص المراجعة وقراءة أسماء أسراره.
 *
 * The rotation verdict and the "left blank, keep the stored secret" rule are
 * both computed against the row this read saw, so it must be the revision's
 * row; a row that does not exist yet reads as version 0.
 */
function assertStoredVersion(stored: StoredEmailSecrets, expected: number | null): void {
  if ((expected ?? 0) !== stored.version) throw new Error("EMAIL_SETTINGS_CONFLICT");
}

/**
 * يحدد هل يغيّر سرّ الويب هوك المُدخل مفتاح التوقيع المحفوظ فعلاً.
 *
 * Compared on decoded key bytes, the way `verifySvixSignature` reads them, so
 * adding or dropping the `whsec_` prefix does not restart the grace window or
 * retire the real previous key. No stored key means a first setup, which has
 * nothing to rotate away from. A stored key that cannot be decrypted counts as
 * rotated: the previous key it points to is then unreadable too, and the
 * webhook falls back to the current key only. A failed database read is not
 * that case and propagates, so a transient error never retires the real
 * previous key. Nothing about either value is logged or returned.
 */
async function webhookKeyChanged(
  companyId: string,
  stored: StoredEmailSecrets,
  supplied: string,
): Promise<boolean> {
  if (!supplied || !stored.ownerId || !stored.names.has(RESEND_WEBHOOK_SECRET_NAME)) return false;
  try {
    const current = await readCompanySecret(
      companyClient(companyId),
      companyId,
      stored.ownerId,
      RESEND_WEBHOOK_SECRET_NAME,
      stored.version,
    );
    return current === null || !sameSvixSigningKey(current, supplied);
  } catch (error) {
    if (error instanceof SecretsError) return true;
    throw error;
  }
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
function requireSecret(
  supplied: string,
  stored: StoredEmailSecrets,
  name: string,
  label: string,
): void {
  if (!supplied && !stored.names.has(name)) {
    throw new Error(`EMAIL_SECRET_REQUIRED: ${label} is required on first setup.`);
  }
}

/**
 * يجهّز حمولة خيار Resend الخاص: المفتاح وسرّ الويب هوك المشفّران إن تغيّرا،
 * وحكم تغيّر مفتاح توقيع الويب هوك فعلاً.
 */
async function resendPayload(
  companyId: string,
  input: Extract<SaveCompanyEmailSettingsInput, { option: "resend" }>,
): Promise<EmailOptionPayload> {
  const apiKey = suppliedSecret(input.apiKey);
  const webhookSecret = suppliedSecret(input.webhookSecret);
  const stored = await existingSecrets(companyId, "resend");
  assertStoredVersion(stored, input.expectedRevision.resend);
  requireSecret(apiKey, stored, EMAIL_SECRET_NAMES.resend, "Resend API key");
  requireSecret(webhookSecret, stored, RESEND_WEBHOOK_SECRET_NAME, "Resend webhook secret");

  const secrets: EncryptedSecretRpcItem[] = [];
  if (apiKey) secrets.push(buildEncryptedSecretItem(EMAIL_SECRET_NAMES.resend, apiKey));
  if (webhookSecret) {
    secrets.push(buildEncryptedSecretItem(RESEND_WEBHOOK_SECRET_NAME, webhookSecret));
  }
  return {
    fromEmail: input.fromEmail.trim(),
    config: {},
    secrets,
    webhookRotated: await webhookKeyChanged(companyId, stored, webhookSecret),
  };
}

/**
 * يجهّز حمولة خيار SMTP الخاص: بيانات الخادم وكلمة المرور المشفّرة إن تغيّرت.
 */
async function smtpPayload(
  companyId: string,
  input: Extract<SaveCompanyEmailSettingsInput, { option: "smtp" }>,
): Promise<EmailOptionPayload> {
  const password = suppliedSecret(input.password);
  const stored = await existingSecrets(companyId, "smtp");
  assertStoredVersion(stored, input.expectedRevision.smtp);
  requireSecret(password, stored, EMAIL_SECRET_NAMES.smtp, "SMTP password");
  const host = input.host.trim();
  // Refused at save as well as at connect, so a forbidden host is never stored.
  await resolveSafeSmtpAddresses(host, input.port);

  return {
    fromEmail: input.fromEmail.trim(),
    config: { host, port: String(input.port), user: input.user.trim() },
    secrets: password ? [buildEncryptedSecretItem(EMAIL_SECRET_NAMES.smtp, password)] : [],
    webhookRotated: false,
  };
}

/**
 * يحفظ خيار إرسال البريد للشركة ومزوّدها وأسرارها المشفّرة في معاملة واحدة.
 *
 * First save of an own option must supply all required secrets; subsequent
 * saves may omit a secret to copy the stored one forward inside the RPC.
 * The form sends the company-wide revision it was built from (option plus
 * both provider row versions); a stale one fails with the fixed
 * `EMAIL_SETTINGS_CONFLICT` before any stored credential is reused, and the
 * same revision travels to the RPC with the rotation verdict, so a save that
 * lost a race to another one fails there too and the admin reloads. A
 * failed read fails with `EMAIL_SETTINGS_READ_FAILED`, never database text.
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
  if (input.option === "resend" || input.option === "smtp") {
    await requireIntegrationVisible(db, integrationKeyForProviderConfig(input.option));
  }
  await assertFormRevision(companyId, input.expectedRevision);
  const payload: EmailOptionPayload =
    input.option === "resend"
      ? await resendPayload(companyId, input)
      : input.option === "smtp"
        ? await smtpPayload(companyId, input)
        : { fromEmail: null, config: {}, secrets: [], webhookRotated: false };

  const { data, error } = await db.rpc("save_company_email_settings", {
    p_option: input.option,
    p_from_email: payload.fromEmail,
    p_config: payload.config,
    p_secrets: payload.secrets as unknown as Json,
    p_actor_id: actorId,
    p_webhook_rotated: payload.webhookRotated,
    p_expected_revision: input.expectedRevision as unknown as Json,
  });

  if (error?.message.includes("EMAIL_SETTINGS_CONFLICT"))
    throw new Error("EMAIL_SETTINGS_CONFLICT");
  if (error) {
    // Raw Postgres text can name constraints and columns; keep it in the server log only.
    console.error("EMAIL_SETTINGS_SAVE_FAILED", { companyId, code: error.code });
    throw new Error("EMAIL_SETTINGS_SAVE_FAILED");
  }
  const result = (data ?? {}) as { option?: string; secrets_version?: number };
  return {
    option: input.option,
    secretsVersion: Number(result.secrets_version ?? 0),
  };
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
 * يقرأ خيار الإرسال المحفوظ للشركة، ليُسجَّل مع الحجز قبل حسم المُرسِل.
 */
async function readSendingOption(
  db: ReturnType<typeof companyClient>,
  companyId: string,
): Promise<"platform" | "resend" | "smtp"> {
  const { data, error } = await db
    .from("companies")
    .select("email_sending_option")
    .eq("id", companyId)
    .maybeSingle();
  if (error || !data) throw new Error("EMAIL_TEST_OPTION_READ_FAILED");
  const option = data.email_sending_option;
  return option === "resend" || option === "smtp" ? option : "platform";
}

/**
 * يحجز خانة من حصة الساعة باسم المشرف، ويعيد رمز الرفض الثابت إن لم يُحجز.
 *
 * The count and the reservation run in one locked transaction, so a burst of
 * concurrent requests cannot all pass the hourly limit. The database message
 * is never returned or logged: it can name tables and constraint values.
 */
async function reserveTestSlot(
  db: ReturnType<typeof companyClient>,
  companyId: string,
  actorId: string,
  to: string,
): Promise<{ option: "platform" | "resend" | "smtp" } | { error: EmailTestErrorCode }> {
  try {
    const option = await readSendingOption(db, companyId);
    const { error } = await db.rpc("reserve_company_email_test", {
      p_actor_id: actorId,
      p_to: to,
      p_option: option,
      p_limit: TEST_EMAIL_HOURLY_LIMIT,
    });
    if (!error) return { option };
    if (error.message.includes("EMAIL_TEST_RATE_LIMITED"))
      return { error: "EMAIL_TEST_RATE_LIMITED" };
  } catch {
    // Falls through to the fixed reservation failure below.
  }
  console.error("EMAIL_TEST_RESERVATION_FAILED", { companyId });
  return { error: "EMAIL_TEST_RESERVATION_FAILED" };
}

/**
 * يحوّل خطأ حسم المُرسِل قبل رسالة الاختبار إلى رمز ثابت.
 *
 * A failed settings read is transient, so it gets the "try again in a moment"
 * code rather than the one asking the admin to re-enter a credential that may
 * be fine; anything else thrown while decrypting means the stored credential
 * itself is unreadable.
 */
function resolveFailureCode(error: unknown): EmailTestErrorCode {
  if ((error as { code?: unknown } | null)?.code === EMAIL_SENDER_NOT_CONFIGURED) {
    return "EMAIL_TEST_NOT_CONFIGURED";
  }
  if (error instanceof Error && error.message === EMAIL_SETTINGS_READ_FAILED) {
    return "EMAIL_TEST_RESERVATION_FAILED";
  }
  return "EMAIL_TEST_CREDENTIAL_UNREADABLE";
}

/**
 * يقرأ مراجعة إعدادات البريد، أو null إن فشلت القراءة برمزها الثابت.
 *
 * The revision only labels a test result; a failed read makes it unknown
 * rather than refusing a send whose sender was resolved and slot reserved.
 */
async function readRevisionOrUnknown(
  db: ReturnType<typeof companyClient>,
  companyId: string,
): Promise<EmailTestRevision | null> {
  try {
    return await readEmailSettingsRevision(db, companyId);
  } catch (error) {
    if (error instanceof Error && error.message === EMAIL_SETTINGS_READ_FAILED) return null;
    throw error;
  }
}

/**
 * يحسم مُرسِل الشركة ويرسل رسالة الاختبار، ويعيد النتيجة برمز ثابت عند الفشل.
 *
 * Runs after the reservation, so a missing or undecryptable credential is
 * counted and audited like any other failed attempt.
 */
async function deliverTestEmail(
  db: ReturnType<typeof companyClient>,
  companyId: string,
  to: string,
): Promise<{ option?: "platform" | "resend" | "smtp"; result: CompanyEmailTestResult }> {
  let sender: Awaited<ReturnType<typeof resolveEmailSender>>;
  let revision: EmailTestRevision | null;
  try {
    // Read on both sides of resolving the sender: when they agree no save
    // landed in between, so the revision is the one the sender was read at.
    // When they differ, or either read fails, the revision is unknown and the
    // card says so; only labelling the send failed, so the send still goes.
    const before = await readRevisionOrUnknown(db, companyId);
    sender = await resolveEmailSender({ companyId, locale: "ar" });
    const after = before ? await readRevisionOrUnknown(db, companyId) : null;
    revision =
      before && after && emailRevisionKey(before) === emailRevisionKey(after) ? before : null;
  } catch (error) {
    return { result: { ok: false, error: resolveFailureCode(error) } };
  }
  const provider = sender.providers[0];
  if (!provider || sender.mode === "none") {
    return { option: sender.option, result: { ok: false, error: "EMAIL_TEST_NOT_CONFIGURED" } };
  }

  const content = buildTestEmailHtml();
  const message = {
    config: provider.config,
    from: provider.from,
    to: [to],
    subject: content.subject,
    body: content.html,
    text: content.text,
    ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
  };
  try {
    if (provider.provider === "resend") await sendWithResend(message);
    else await sendWithSmtp(message);
    return {
      option: sender.option,
      result: { ok: true, from: provider.from, replyTo: sender.replyTo ?? null, revision },
    };
  } catch (error) {
    return { option: sender.option, result: { ok: false, error: emailTestFailureCode(error) } };
  }
}

/**
 * يرسل رسالة اختبار متزامنة عبر خيار البريد المحفوظ للشركة، مع حدّ 5 رسائل في الساعة وتدقيق كل محاولة.
 *
 * Returns `{ ok, from, replyTo, revision }` (the sender and settings actually used) or a fixed
 * `EMAIL_TEST_*` code, never provider or database text. An outcome audit that fails to write is logged with a fixed
 * code and does not turn a delivered test into an error: the attempt itself is
 * already recorded by the reservation.
 */
export async function sendCompanyTestEmailForCompany(
  companyId: string,
  actorId: string,
  input: SendCompanyTestEmailInput,
): Promise<CompanyEmailTestResult> {
  const db = companyClient(companyId);
  const revision = await readEmailSettingsRevision(db, companyId);
  if (revision.option === "resend" || revision.option === "smtp") {
    await requireIntegrationVisible(db, integrationKeyForProviderConfig(revision.option));
  }
  const reservation = await reserveTestSlot(db, companyId, actorId, input.to);
  if ("error" in reservation) return { ok: false, error: reservation.error };

  const { option, result } = await deliverTestEmail(db, companyId, input.to);
  const { error: auditError } = await db.rpc("write_audit", {
    p_action: "email_settings.test",
    p_entity_type: "company",
    p_entity_id: companyId,
    p_before: null,
    // `initiated_by`: write_audit ignores `p_actor_id` for company_service.
    p_after: {
      to: input.to,
      option: option ?? reservation.option,
      ok: result.ok,
      initiated_by: actorId,
    },
    p_result: result.ok ? "success" : "failure",
    p_error_code: result.ok ? null : result.error,
    p_actor_id: actorId,
  });
  if (auditError) console.error("EMAIL_TEST_AUDIT_FAILED", { companyId });

  return result;
}
