import type { SupabaseClient } from "@supabase/supabase-js";

import { companyClient } from "@/company/companyClient.server";
import { decodeByteaHex } from "@/gateways/connectionStore.server";
import type { Database, Json, LocaleCode, Tables } from "@/integrations/supabase/database.types";
import { isRefusedSmtpHost } from "@/lib/providers/smtpHostGuard.server";
import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";
import {
  configValue,
  DECRYPTED_SECRET_KEY,
  effectiveSmtpPort,
  EmailSenderNotConfiguredError,
} from "@/lib/providers/types";
import { decryptSecret } from "@/lib/secrets.server";

/*
 * مُرسِل البريد لكل شركة (قصة المستخدم 10، والترحيل 344).
 *
 * The company's `companies.email_sending_option` is the single source of truth:
 *   1. `platform` — IJARY's platform Resend sender only (never platform SMTP),
 *      requiring `PLATFORM_EMAIL_PROVIDER === "resend"`, `PLATFORM_EMAIL_FROM`,
 *      and `RESEND_API_KEY`; otherwise `none` (`platform_unavailable`).
 *   2. `resend` / `smtp` — that specific `provider_configs` row only, which must
 *      be enabled and have `secrets_version > 0` with encrypted credentials in
 *      `company_secrets`; otherwise `none` (`own_not_configured`), with no
 *      silent fallback to the platform sender or env references.
 *
 * The platform sender shows the company's name as the display name and the
 * company's address as the reply-to, so the renter sees their landlord rather
 * than the platform's no-reply address (FR-068).
 */

/** المزوّدان اللذان يرسلان البريد. */
export const EMAIL_PROVIDERS = ["resend", "smtp"] as const;

export type EmailProviderKind = (typeof EMAIL_PROVIDERS)[number];

/** خيار إرسال البريد المحفوظ للشركة. */
export type EmailSendingOption = "platform" | "resend" | "smtp";

/** سبب عدم توفّر مُرسِل عند `mode === "none"`. */
export type EmailSenderFailureReason = "platform_unavailable" | "own_not_configured";

/**
 * اسم السر الذي يحمله كل مزوّد في `company_secrets`.
 *
 * Migration 332 documents the convention; the row's `owner_id` is the
 * `provider_configs` row that owns the sender.
 */
export const EMAIL_SECRET_NAMES: Record<EmailProviderKind, string> = {
  resend: "api_key",
  smtp: "password",
};

/** اسم سرّ توقيع ويب هوك Resend الخاص بالشركة داخل `company_secrets`. */
export const RESEND_WEBHOOK_SECRET_NAME = "webhook_secret";

/**
 * إعداد مزوّد المنصة للشركات: Resend فقط عبر متغيّر البيئة.
 *
 * IJARY's SMTP is never offered to companies (shared reputation and Gmail
 * volume limits), so only Resend appears here.
 */
const PLATFORM_RESEND_CONFIG: Json = { secret_env: "RESEND_API_KEY" };

/** كيف يرسل الشركة بريدها. */
export type EmailSenderMode = "own" | "platform" | "none";

/**
 * حالة مُرسِل البريد كما تُعرض في إعدادات الإشعارات: بلا أي سرّ (آخر 4 محارف فقط).
 */
export interface EmailSenderStatus {
  /** الخيار المحفوظ للشركة (`platform` | `resend` | `smtp`). */
  option: EmailSendingOption;
  /** `own`: مُرسِل الشركة، `platform`: مُرسّل المنصة، `none`: لا مُرسّل. */
  mode: EmailSenderMode;
  /** سبب غياب المُرسّل عند `mode === "none"`. */
  reason?: EmailSenderFailureReason;
  /** العنوان الذي تُرسَل منه الرسالة، أو null إن لم يكن هناك مُرسّل. */
  from: string | null;
  /** عنوان الشركة الذي تصل إليه الردود. */
  replyTo: string | null;
  /** هل المُرسّل المختار جاهز للإرسال فعلاً. */
  configured: boolean;
  /** هل مُرسِل المنصة (Resend) متاح الآن، أيّاً كان الخيار المحفوظ. */
  platformAvailable: boolean;
  /** آخر 4 محارف من الأسرار المحفوظة للإصدار الحالي فقط. */
  last4: {
    apiKey?: string;
    webhookSecret?: string;
    password?: string;
  };
  /**
   * عنوان المُرسِل المحفوظ في صف كل مزوّد خاص، كلٌّ على حدة.
   *
   * The form keeps one From draft per provider; one shared value would carry
   * the Resend address into the SMTP panel (or back) on a switch.
   */
  savedFrom: { resend?: string; smtp?: string };
  /** مراجعة إعدادات البريد التي بُني منها النموذج؛ تُعاد مع كل حفظ. */
  revision: EmailSettingsRevision;
  /** إعدادات خادم SMTP غير السرية لكل صف SMTP موجود؛ المضيف فارغ إن لم يُكتب، والمنفذ null إن لم يُقرأ. */
  smtp?: {
    host: string;
    port: number | null;
    user: string;
  };
  /** مسار ويب هوك Resend الخاص بالشركة؛ يُعاد لكل خيار ليُسجَّل في Resend قبل أول حفظ. */
  webhookPath?: string;
}

/** مزوّد جاهز للإرسال: إعداداته وبيانات اعتماده مفكوكة التشفير. */
export interface EmailSenderProvider {
  provider: EmailProviderKind;
  /** إعدادات المزوّد، وفيها سرّ الشركة بعد فك التشفير. */
  config: Json;
  /** العنوان الذي تُرسَل منه الرسالة. */
  from: string;
}

/** المُرسِل المحسوم للشركة: من يرسل، ومن أين، وإلى أين تصل الردود. */
export interface ResolvedEmailSender {
  option: EmailSendingOption;
  mode: EmailSenderMode;
  reason?: EmailSenderFailureReason;
  /** المزوّدون الجاهزون للإرسال. */
  providers: EmailSenderProvider[];
  from: string | null;
  replyTo: string | null;
}

/** صف مُرسِل البريد، ومعه عمود إصدار الأسرار الذي يضيفه الترحيل 332. */
export type EmailProviderRow = Tables<"provider_configs">;

/** هوية الشركة التي يحتاجها المُرسِل: الاسم، والعنوان، وخيار الإرسال. */
export interface CompanyIdentity {
  displayName: string;
  email: string | null;
  option: EmailSendingOption;
}

/** ما خطّته وحدة الإرسال قبل فكّ الأسرار: من يرسل، وبأي مزوّد. */
interface SenderPlan {
  option: EmailSendingOption;
  mode: EmailSenderMode;
  reason?: EmailSenderFailureReason;
  from: string | null;
  replyTo: string | null;
  /** صف مُرسّل الشركة المختار عندما يكون `mode === "own"`. */
  ownRow: EmailProviderRow | null;
  /** مزوّد المنصة حين يكون `mode === "platform"`. */
  platform: "resend" | null;
}

/**
 * مراجعة إعدادات البريد على مستوى الشركة: الخيار الفعّال وإصدار صفّي المزوّدين الخاصين.
 *
 * A save is refused with `EMAIL_SETTINGS_CONFLICT` unless all three still
 * match, here and again in `save_company_email_settings` under a lock on the
 * company row and both provider rows. The option is part of it because a
 * switch alone (say SMTP to Platform) bumps no row version, yet a form loaded
 * before it would undo it. A row version is its `secrets_version`, which every
 * save of that row bumps, or null when the row does not exist yet. Nothing in
 * it is secret: it only counts saves.
 */
export interface EmailSettingsRevision {
  option: EmailSendingOption;
  resend: number | null;
  smtp: number | null;
}

/**
 * يبني مراجعة إعدادات البريد من الخيار المحفوظ وصفوف المزوّدين كما قُرئت.
 */
export function emailSettingsRevision(
  option: EmailSendingOption,
  rows: ReadonlyArray<Pick<EmailProviderRow, "provider" | "secrets_version">>,
): EmailSettingsRevision {
  const versionOf = (provider: EmailProviderKind) => {
    const row = rows.find((candidate) => candidate.provider === provider);
    return row ? (row.secrets_version ?? 0) : null;
  };
  return { option, resend: versionOf("resend"), smtp: versionOf("smtp") };
}

/**
 * يقرأ مراجعة إعدادات البريد الحالية للشركة من قاعدة البيانات.
 */
export async function readEmailSettingsRevision(
  db: SupabaseClient<Database>,
  companyId: string,
): Promise<EmailSettingsRevision> {
  const { data: company, error: companyError } = await db
    .from("companies")
    .select("email_sending_option")
    .eq("id", companyId)
    .maybeSingle();
  if (companyError || !company) {
    throw emailSettingsReadFailed("EMAIL_SETTINGS_OPTION_READ_FAILED", companyId, companyError);
  }
  const { data: rows, error: rowsError } = await db
    .from("provider_configs")
    .select("provider, secrets_version")
    .in("provider", [...EMAIL_PROVIDERS]);
  if (rowsError) {
    throw emailSettingsReadFailed("EMAIL_SETTINGS_PROVIDERS_READ_FAILED", companyId, rowsError);
  }
  return emailSettingsRevision(normalizeOption(company.email_sending_option), rows ?? []);
}

/** رمز ثابت لفشل قراءة إعدادات البريد من قاعدة البيانات؛ لا يحمل نصّها أبداً. */
export const EMAIL_SETTINGS_READ_FAILED = "EMAIL_SETTINGS_READ_FAILED";

/**
 * يسجّل فشل قراءة إعدادات البريد بحدث ثابت، ومعه الشركة ورمز Postgres فقط، ويعيد خطأً برمز ثابت.
 *
 * The settings, test and status handlers are called from the browser, and a
 * thrown message reaches the caller. Postgres text can name tables,
 * constraints and values, so it stays out of both the log and the response;
 * the SQLSTATE code is enough to tell a timeout from a permission error.
 */
export function emailSettingsReadFailed(
  event: string,
  companyId: string,
  error: { code?: string } | null,
): Error {
  console.error(event, { companyId, code: error?.code ?? null });
  return new Error(EMAIL_SETTINGS_READ_FAILED);
}

/**
 * يتحقق من صلاحية قيمة خيار الإرسال ويعيد `"platform"` كافتراضي آمن.
 */
function normalizeOption(value: unknown): EmailSendingOption {
  if (value === "resend" || value === "smtp") return value;
  return "platform";
}

/**
 * يقرأ اسم الشركة وعنوانها وخيار الإرسال المحفوظ لها.
 */
async function readCompanyIdentity(
  db: SupabaseClient<Database>,
  companyId: string,
  locale: LocaleCode,
): Promise<CompanyIdentity> {
  const { data, error } = await db
    .from("companies")
    .select("name_ar, name_en, email, email_sending_option")
    .eq("id", companyId)
    .maybeSingle();
  if (error) throw emailSettingsReadFailed("EMAIL_COMPANY_IDENTITY_READ_FAILED", companyId, error);
  if (!data) throw emailSettingsReadFailed("EMAIL_COMPANY_IDENTITY_MISSING", companyId, null);
  return {
    displayName: (locale === "en" ? data.name_en : data.name_ar) || data.name_ar,
    email: data.email?.trim() || null,
    option: normalizeOption(data.email_sending_option),
  };
}

/**
 * يبني عنوان المُرسِل بصيغة «الاسم <العنوان>»، مع تهريب علامات الاقتباس.
 *
 * The display name is the company's own, so a renter sees who wrote to them.
 */
function displayFrom(displayName: string, address: string): string {
  const escaped = displayName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}" <${address}>`;
}

/**
 * يقرأ مُرسّل Resend للمنصة من البيئة، أو null إن لم يكن مُهيّأً بالكامل.
 *
 * Platform SMTP is intentionally excluded: companies on the `platform` option
 * may only send through platform Resend when `RESEND_API_KEY` is configured.
 */
function platformResendSender(): { address: string } | null {
  const provider = process.env.PLATFORM_EMAIL_PROVIDER?.trim();
  const address = process.env.PLATFORM_EMAIL_FROM?.trim();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (provider !== "resend" || !address || !apiKey) return null;
  return { address };
}

/**
 * يخبر هل يمكن لشركة أن تختار مُرسِل المنصة الآن.
 */
export function isPlatformEmailAvailable(): boolean {
  return platformResendSender() !== null;
}

/**
 * هل صف مُرسِل الشركة صالح للإرسال كما يتطلّبه المُرسِل فعلاً؟
 *
 * Enabled and holding its own encrypted credentials (`secrets_version > 0`).
 * An SMTP row also needs a typed host, and a typed port when it names one
 * through `port_env`: company sends drop every `*_env` key (`ownConfigFields`),
 * so a host or port that lives only in the environment would never reach the
 * transport. The effective port must also be on the transport's allowlist,
 * and the host must not be one the send guard refuses before any lookup
 * (`isRefusedSmtpHost`), or every send would be refused. Migration 344's
 * backfill applies the same rule. A blank From is not checked here on
 * purpose: the send then fails with "sender address is not configured"
 * (visible and retried) instead of being skipped; the status marks it not
 * configured. The credential row itself is checked where it is read.
 */
export function ownRowUsable(row: EmailProviderRow): boolean {
  if (!row.is_enabled || (row.secrets_version ?? 0) <= 0) return false;
  if (row.provider !== "smtp") return true;
  const host = configValue(row.config, "host");
  if (!host || isRefusedSmtpHost(host)) return false;
  const port = effectiveSmtpPort(row.config);
  return port !== null && (ALLOWED_SMTP_PORTS as readonly number[]).includes(port);
}

/** عدد محاولات قراءة الإعدادات قبل رفض قراءة لا تستقر. */
const SETTINGS_READ_ATTEMPTS = 3;

/**
 * يقرأ هوية الشركة وصفوف مُرسِلها من حالة إعدادات واحدة.
 *
 * `save_company_email_settings` changes the option and the provider rows in
 * one transaction, but they arrive here in separate requests. The option is
 * read on both sides of the rows: when the two reads agree, no save that moved
 * the option landed in between, so the rows belong to that option's state (a
 * save that keeps the option changes rows only, and one row read sees it
 * whole). Otherwise a save switched provider mid-read, say Resend to SMTP,
 * and the rows could pair the new option with the old enabled row, reporting
 * `own_not_configured` for a configured sender; that read is retried, and one
 * that never settles fails closed as a settings read failure.
 */
export async function readSenderSettings(
  db: SupabaseClient<Database>,
  companyId: string,
  locale: LocaleCode,
  loadRows: () => Promise<EmailProviderRow[]>,
): Promise<{ identity: CompanyIdentity; rows: EmailProviderRow[] }> {
  for (let attempt = 0; attempt < SETTINGS_READ_ATTEMPTS; attempt += 1) {
    const before = await readCompanyIdentity(db, companyId, locale);
    const rows = await loadRows();
    const identity = await readCompanyIdentity(db, companyId, locale);
    if (identity.option === before.option) return { identity, rows };
  }
  throw emailSettingsReadFailed("EMAIL_SETTINGS_SNAPSHOT_UNSTABLE", companyId, null);
}

/**
 * يخطّط الإرسال بناءً على `companies.email_sending_option` دون أي تراجع صامت.
 *
 * `identity` and `ownProviders` must come from one `readSenderSettings` read.
 */
export function planSender(
  identity: CompanyIdentity,
  ownProviders: EmailProviderRow[],
): SenderPlan {
  if (identity.option === "platform") {
    const platform = platformResendSender();
    if (!platform) {
      return {
        option: "platform",
        mode: "none",
        reason: "platform_unavailable",
        from: null,
        replyTo: identity.email,
        ownRow: null,
        platform: null,
      };
    }
    return {
      option: "platform",
      mode: "platform",
      from: displayFrom(identity.displayName, platform.address),
      replyTo: identity.email,
      ownRow: null,
      platform: "resend",
    };
  }

  const ownRow = ownProviders.find((row) => row.provider === identity.option && ownRowUsable(row));
  if (!ownRow) {
    return {
      option: identity.option,
      mode: "none",
      reason: "own_not_configured",
      from: null,
      replyTo: identity.email,
      ownRow: null,
      platform: null,
    };
  }

  return {
    option: identity.option,
    mode: "own",
    from: ownRow.from_email?.trim() || null,
    replyTo: identity.email,
    ownRow,
    platform: null,
  };
}

/**
 * يقرأ سرّ الشركة من `company_secrets` ويفكّ تشفيره، أو null إن لم يوجد.
 *
 * The credential is stored per provider row and per version, exactly like the
 * payment gateways' credentials (migration 319), so a rotated secret never
 * leaves the previous version readable by the running send. `companyId` only
 * labels the fixed log line of a failed read (`emailSettingsReadFailed`).
 */
export async function readCompanySecret(
  db: SupabaseClient<Database>,
  companyId: string,
  ownerId: string,
  name: string,
  version: number,
): Promise<string | null> {
  const { data, error } = await db
    .from("company_secrets")
    .select("ciphertext, iv, auth_tag, key_version")
    .eq("owner_kind", "email")
    .eq("owner_id", ownerId)
    .eq("name", name)
    .eq("version", version);
  if (error) throw emailSettingsReadFailed("EMAIL_COMPANY_SECRET_READ_FAILED", companyId, error);

  const row = (data ?? [])[0];
  if (!row) return null;
  return decryptSecret({
    ciphertext: decodeByteaHex(row.ciphertext),
    iv: decodeByteaHex(row.iv),
    authTag: decodeByteaHex(row.auth_tag),
    keyVersion: row.key_version,
  });
}

/**
 * يُسقط من إعدادات صف الشركة كل مرجع لمتغير بيئة (`*_env`).
 *
 * A company row naming `host_env` / `secret_env` would make the transport
 * treat it as the platform's own endpoint and skip the SSRF guard (only a
 * typed `host` is vetted), so company sends only ever see typed values.
 */
function ownConfigFields(config: Json | null): Record<string, unknown> {
  const fields = (config ?? {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !key.endsWith("_env")));
}

/**
 * يبني إعدادات مزوّد الشركة من سرّه المشفّر في `company_secrets` حصراً.
 *
 * Env-reference fallbacks (`config.secret_env`) are intentionally forbidden for
 * company sends: a company's own option must hold its own encrypted secret
 * (`secrets_version > 0`), never borrow platform credentials.
 */
async function ownProvider(
  db: SupabaseClient<Database>,
  row: EmailProviderRow,
): Promise<EmailSenderProvider> {
  const provider = row.provider as EmailProviderKind;
  const version = row.secrets_version ?? 0;
  const secret =
    version > 0
      ? await readCompanySecret(db, row.company_id, row.id, EMAIL_SECRET_NAMES[provider], version)
      : null;
  if (!secret) {
    throw new EmailSenderNotConfiguredError(
      `The company's ${provider} sender has no encrypted credential.`,
    );
  }
  const config = { ...ownConfigFields(row.config), [DECRYPTED_SECRET_KEY]: secret } as Json;
  const from = row.from_email?.trim() || "";
  return { provider, config, from };
}

/**
 * يحسم مُرسِل البريد للشركة مع أسرارها مفكوكة، جاهزاً للإرسال.
 *
 * Reads `companies.email_sending_option` and resolves only that path — no
 * silent fallback between an own option and the platform sender. With
 * `requiredOption`, a company on any other option gets the `none` result
 * before any credential is read or decrypted (the mailbox send needs the
 * company's own Resend and nothing else).
 */
export async function resolveEmailSender(input: {
  companyId: string;
  locale: LocaleCode;
  requiredOption?: EmailSendingOption;
}): Promise<ResolvedEmailSender> {
  const db = companyClient(input.companyId);
  const { identity, rows } = await readSenderSettings(
    db,
    input.companyId,
    input.locale,
    async () => {
      const { data, error } = await db
        .from("provider_configs")
        .select("*")
        .eq("is_enabled", true)
        .in("provider", [...EMAIL_PROVIDERS]);
      if (error) {
        throw emailSettingsReadFailed("EMAIL_PROVIDER_CONFIGS_READ_FAILED", input.companyId, error);
      }
      return (data ?? []) as EmailProviderRow[];
    },
  );

  const plan = planSender(identity, rows);

  if (input.requiredOption && plan.option !== input.requiredOption) {
    return {
      option: plan.option,
      mode: "none",
      reason: "own_not_configured",
      providers: [],
      from: null,
      replyTo: plan.replyTo,
    };
  }

  if (plan.mode === "own" && plan.ownRow) {
    const provider = await ownProvider(db, plan.ownRow);
    return {
      option: plan.option,
      mode: "own",
      providers: [provider],
      from: plan.from,
      replyTo: plan.replyTo,
    };
  }

  if (plan.mode === "platform" && plan.platform) {
    return {
      option: "platform",
      mode: "platform",
      providers: [
        {
          provider: "resend",
          config: PLATFORM_RESEND_CONFIG,
          from: plan.from ?? "",
        },
      ],
      from: plan.from,
      replyTo: plan.replyTo,
    };
  }

  return {
    option: plan.option,
    mode: "none",
    reason: plan.reason,
    providers: [],
    from: null,
    replyTo: plan.replyTo,
  };
}
