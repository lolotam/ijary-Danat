import type { SupabaseClient } from "@supabase/supabase-js";

import { companyClient } from "@/company/companyClient.server";
import { decodeByteaHex } from "@/gateways/connectionStore.server";
import type { Database, Json, LocaleCode, Tables } from "@/integrations/supabase/database.types";
import {
  configValue,
  DECRYPTED_SECRET_KEY,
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
const EMAIL_PROVIDERS = ["resend", "smtp"] as const;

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
  /** إعدادات خادم SMTP غير السرية إن وُجدت. */
  smtp?: {
    host: string;
    port: number;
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
interface CompanyIdentity {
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
  if (error) throw new Error(`company identity read failed: ${error.message}`);
  if (!data) throw new Error(`company identity read failed: company ${companyId} not found`);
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
 * يخطّط الإرسال بناءً على `companies.email_sending_option` دون أي تراجع صامت.
 */
async function planSender(
  db: SupabaseClient<Database>,
  companyId: string,
  locale: LocaleCode,
  ownProviders: EmailProviderRow[],
): Promise<SenderPlan> {
  const identity = await readCompanyIdentity(db, companyId, locale);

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

  const ownRow = ownProviders.find(
    (row) => row.provider === identity.option && row.is_enabled && (row.secrets_version ?? 0) > 0,
  );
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
 * leaves the previous version readable by the running send.
 */
export async function readCompanySecret(
  db: SupabaseClient<Database>,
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
  if (error) throw new Error(`company secret read failed: ${error.message}`);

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
    version > 0 ? await readCompanySecret(db, row.id, EMAIL_SECRET_NAMES[provider], version) : null;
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
 * silent fallback between an own option and the platform sender.
 */
export async function resolveEmailSender(input: {
  companyId: string;
  locale: LocaleCode;
  ownProviders?: EmailProviderRow[];
}): Promise<ResolvedEmailSender> {
  const db = companyClient(input.companyId);
  let ownProviders = input.ownProviders;
  if (!ownProviders) {
    const { data, error } = await db
      .from("provider_configs")
      .select("*")
      .eq("is_enabled", true)
      .in("provider", [...EMAIL_PROVIDERS]);
    if (error) throw new Error(`provider_configs read failed: ${error.message}`);
    ownProviders = (data ?? []) as EmailProviderRow[];
  }

  const plan = await planSender(db, input.companyId, input.locale, ownProviders);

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

/**
 * يقرأ آخر 4 محارف من أسرار البريد المحفوظة عند الإصدار الحالي لكل صف مزوّد.
 *
 * Selects only `name` and `last4` — never ciphertext or plaintext.
 */
async function readEmailLast4(
  db: SupabaseClient<Database>,
  rows: EmailProviderRow[],
): Promise<EmailSenderStatus["last4"]> {
  const result: EmailSenderStatus["last4"] = {};
  for (const row of rows) {
    if ((row.secrets_version ?? 0) <= 0) continue;
    const { data, error } = await db
      .from("company_secrets")
      .select("name, last4")
      .eq("owner_kind", "email")
      .eq("owner_id", row.id)
      .eq("version", row.secrets_version);
    if (error) throw new Error(`company_secrets last4 read failed: ${error.message}`);
    for (const secret of data ?? []) {
      if (!secret.last4) continue;
      if (row.provider === "resend" && secret.name === EMAIL_SECRET_NAMES.resend) {
        result.apiKey = secret.last4;
      }
      if (row.provider === "resend" && secret.name === RESEND_WEBHOOK_SECRET_NAME) {
        result.webhookSecret = secret.last4;
      }
      if (row.provider === "smtp" && secret.name === EMAIL_SECRET_NAMES.smtp) {
        result.password = secret.last4;
      }
    }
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
  const portRaw = configValue(smtpRow.config, "port");
  const port = portRaw ? Number(portRaw) : 587;
  const user = configValue(smtpRow.config, "user") ?? "";
  return {
    host,
    port: Number.isFinite(port) ? port : 587,
    user,
  };
}

/**
 * يقرأ حالة مُرسِل البريد للشركة: الخيار، والوضع، والسبب، وآخر 4 محارف فقط.
 *
 * Never selects or returns ciphertext or plaintext secrets.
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
  if (error) throw new Error(`provider_configs read failed: ${error.message}`);

  const rows = (data ?? []) as EmailProviderRow[];
  const plan = await planSender(db, companyId, locale, rows);
  const last4 = await readEmailLast4(db, rows);
  const smtp = readSmtpPreview(rows);

  return {
    option: plan.option,
    mode: plan.mode,
    ...(plan.reason ? { reason: plan.reason } : {}),
    from: plan.from,
    replyTo: plan.replyTo,
    configured: plan.mode !== "none",
    // Read independently of the saved option, so a company on its own sender
    // is not offered a platform sender that cannot deliver.
    platformAvailable: isPlatformEmailAvailable(),
    last4,
    ...(smtp ? { smtp } : {}),
    // Returned for every option: the admin registers this URL in Resend to get
    // the webhook secret that the first Resend save requires.
    webhookPath: `/api/public/webhooks/resend/${companyId}`,
  };
}
