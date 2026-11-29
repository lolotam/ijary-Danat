import type { SupabaseClient } from "@supabase/supabase-js";

import { companyClient } from "@/company/companyClient.server";
import {
  EMAIL_PROVIDERS,
  EMAIL_SECRET_NAMES,
  emailSettingsReadFailed,
  emailSettingsRevision,
  isPlatformEmailAvailable,
  planSender,
  readSenderSettings,
  RESEND_WEBHOOK_SECRET_NAME,
  type EmailProviderKind,
  type EmailProviderRow,
  type EmailSenderStatus,
} from "@/fns/emailSender.server";
import type { Database, LocaleCode } from "@/integrations/supabase/database.types";
import { configValue, effectiveSmtpPort } from "@/lib/providers/types";

/*
 * حالة مُرسِل البريد للشركة كما تعرضها شاشة الإعدادات: بلا أي سرّ.
 *
 * Split from `emailSender.server.ts`, which resolves and decrypts the sender
 * for a real send; this module only reads names and `last4` of the stored
 * secrets, never ciphertext or plaintext.
 */

/** أسماء الأسرار المحفوظة عند الإصدار الحالي لصف واحد، مع آخر 4 محارف لكل منها. */
type CurrentSecrets = Map<string, string | null>;

/**
 * يقرأ أسماء الأسرار وآخر 4 محارف منها عند الإصدار الحالي لكل صف مزوّد.
 *
 * Selects only `name` and `last4` — never ciphertext or plaintext.
 */
async function readCurrentSecrets(
  db: SupabaseClient<Database>,
  companyId: string,
  rows: EmailProviderRow[],
): Promise<Map<string, CurrentSecrets>> {
  const byRow = new Map<string, CurrentSecrets>();
  for (const row of rows) {
    if ((row.secrets_version ?? 0) <= 0) continue;
    const { data, error } = await db
      .from("company_secrets")
      .select("name, last4")
      .eq("owner_kind", "email")
      .eq("owner_id", row.id)
      .eq("version", row.secrets_version);
    if (error) throw emailSettingsReadFailed("EMAIL_SECRET_LAST4_READ_FAILED", companyId, error);
    byRow.set(row.id, new Map((data ?? []).map((secret) => [secret.name, secret.last4])));
  }
  return byRow;
}

/**
 * يجمع آخر 4 محارف من أسرار البريد المعروضة في الشاشة.
 */
function last4Of(
  rows: EmailProviderRow[],
  secrets: Map<string, CurrentSecrets>,
): EmailSenderStatus["last4"] {
  const result: EmailSenderStatus["last4"] = {};
  for (const row of rows) {
    const current = secrets.get(row.id);
    if (!current) continue;
    if (row.provider === "resend") {
      const apiKey = current.get(EMAIL_SECRET_NAMES.resend);
      const webhookSecret = current.get(RESEND_WEBHOOK_SECRET_NAME);
      if (apiKey) result.apiKey = apiKey;
      if (webhookSecret) result.webhookSecret = webhookSecret;
    }
    if (row.provider === "smtp") {
      const password = current.get(EMAIL_SECRET_NAMES.smtp);
      if (password) result.password = password;
    }
  }
  return result;
}

/**
 * يعيد عنوان المُرسِل المحفوظ في صف كل مزوّد خاص، كلٌّ على حدة.
 */
function savedFromOf(rows: EmailProviderRow[]): EmailSenderStatus["savedFrom"] {
  const result: EmailSenderStatus["savedFrom"] = {};
  for (const row of rows) {
    const from = row.from_email?.trim();
    if (from && (row.provider === "resend" || row.provider === "smtp")) result[row.provider] = from;
  }
  return result;
}

/**
 * يستخرج إعدادات SMTP غير السرية للعرض في واجهة الإعدادات.
 *
 * The port is the one a send would use (`effectiveSmtpPort`): a written port
 * that does not parse, or a port held only as a `port_env` reference that
 * company sends ignore, is shown as missing, never as 587. Every existing row
 * gets a preview, with a blank host when none is typed: without one the form
 * would fall back to its new-server default of 587, hiding that a legacy
 * `host_env`/`port_env` row has no port a company send can use.
 */
function readSmtpPreview(rows: EmailProviderRow[]): EmailSenderStatus["smtp"] | undefined {
  const smtpRow = rows.find((row) => row.provider === "smtp");
  if (!smtpRow) return undefined;
  return {
    host: configValue(smtpRow.config, "host") ?? "",
    port: effectiveSmtpPort(smtpRow.config),
    user: configValue(smtpRow.config, "user") ?? "",
  };
}

/**
 * يقرأ حالة مُرسِل البريد للشركة: الخيار، والوضع، والسبب، وآخر 4 محارف فقط.
 *
 * "Configured" means a send would actually go out: for an own option the
 * usable row (`ownRowUsable`) must also hold its credential at the current
 * version, which the resolver reads and refuses without, and a nonblank From,
 * without which the send fails.
 */
export async function getEmailSenderStatus(
  companyId: string,
  locale: LocaleCode,
): Promise<EmailSenderStatus> {
  const db = companyClient(companyId);
  const { identity, rows } = await readSenderSettings(db, companyId, locale, async () => {
    const { data, error } = await db
      .from("provider_configs")
      .select("*")
      .in("provider", [...EMAIL_PROVIDERS]);
    if (error)
      throw emailSettingsReadFailed("EMAIL_PROVIDER_CONFIGS_READ_FAILED", companyId, error);
    return (data ?? []) as EmailProviderRow[];
  });
  const plan = planSender(identity, rows);
  const secrets = await readCurrentSecrets(db, companyId, rows);
  const smtp = readSmtpPreview(rows);
  const ownUnusable =
    plan.mode === "own" &&
    plan.ownRow !== null &&
    (!plan.ownRow.from_email?.trim() ||
      !secrets
        .get(plan.ownRow.id)
        ?.has(EMAIL_SECRET_NAMES[plan.ownRow.provider as EmailProviderKind]));
  const mode = ownUnusable ? "none" : plan.mode;
  const reason = ownUnusable ? "own_not_configured" : plan.reason;

  return {
    option: plan.option,
    mode,
    ...(reason ? { reason } : {}),
    from: ownUnusable ? null : plan.from,
    replyTo: plan.replyTo,
    configured: mode !== "none",
    // Read independently of the saved option, so a company on its own sender
    // is not offered a platform sender that cannot deliver.
    platformAvailable: isPlatformEmailAvailable(),
    last4: last4Of(rows, secrets),
    savedFrom: savedFromOf(rows),
    revision: emailSettingsRevision(plan.option, rows),
    ...(smtp ? { smtp } : {}),
    // Returned for every option: the admin registers this URL in Resend to get
    // the webhook secret that the first Resend save requires.
    webhookPath: `/api/public/webhooks/resend/${companyId}`,
  };
}
