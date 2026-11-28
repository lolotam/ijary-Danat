import type { SupabaseClient } from "@supabase/supabase-js";

import { companyClient } from "@/company/companyClient.server";
import {
  EMAIL_PROVIDERS,
  EMAIL_SECRET_NAMES,
  emailSettingsReadFailed,
  isPlatformEmailAvailable,
  planSender,
  RESEND_WEBHOOK_SECRET_NAME,
  type EmailProviderKind,
  type EmailProviderRow,
  type EmailSenderStatus,
} from "@/fns/emailSender.server";
import type { Database, LocaleCode } from "@/integrations/supabase/database.types";
import { configPortValue, configValue, parseSmtpPort } from "@/lib/providers/types";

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
 */
function readSmtpPreview(rows: EmailProviderRow[]): EmailSenderStatus["smtp"] | undefined {
  const smtpRow = rows.find((row) => row.provider === "smtp");
  if (!smtpRow) return undefined;
  const host = configValue(smtpRow.config, "host");
  if (!host) return undefined;
  const portRaw = configPortValue(smtpRow.config);
  const user = configValue(smtpRow.config, "user") ?? "";
  return {
    host,
    port: (portRaw ? parseSmtpPort(portRaw) : null) ?? 587,
    user,
  };
}

/**
 * يعيد إصدار صف كل مزوّد خاص كما قُرئ، ليرسله النموذج مع الحفظ فيُرفض إن كان قديماً.
 *
 * The revision is the row's `secrets_version`, which every save of that row
 * bumps; null when the row does not exist yet (a first setup). It is not a
 * secret: it only counts saves.
 */
function revisionOf(rows: EmailProviderRow[]): EmailSenderStatus["revision"] {
  const versionOf = (provider: EmailProviderKind) => {
    const row = rows.find((candidate) => candidate.provider === provider);
    return row ? (row.secrets_version ?? 0) : null;
  };
  return { resend: versionOf("resend"), smtp: versionOf("smtp") };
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
  const { data, error } = await db
    .from("provider_configs")
    .select("*")
    .in("provider", [...EMAIL_PROVIDERS]);
  if (error) throw emailSettingsReadFailed("EMAIL_PROVIDER_CONFIGS_READ_FAILED", companyId, error);

  const rows = (data ?? []) as EmailProviderRow[];
  const plan = await planSender(db, companyId, locale, rows);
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
    revision: revisionOf(rows),
    ...(smtp ? { smtp } : {}),
    // Returned for every option: the admin registers this URL in Resend to get
    // the webhook secret that the first Resend save requires.
    webhookPath: `/api/public/webhooks/resend/${companyId}`,
  };
}
