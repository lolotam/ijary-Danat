import type { SupabaseClient } from "@supabase/supabase-js";

import { kuwaitE164 } from "@/auth/loginIdentity";
import { isDeliverableEmail, type ResetChannel } from "@/auth/passwordResetCode.server";
import { loadHiddenIntegrations } from "@/company/requireIntegration";
import { resolveEmailSender } from "@/fns/emailSender.server";
import { loadQrConnection } from "@/fns/evolutionSession.server";
import { resolveAccountId } from "@/fns/passwordResetAccount.server";
import type { Database, Json, LocaleCode } from "@/integrations/supabase/database.types";
import { integrationKeyForProviderConfig } from "@/lib/integrationCatalog";
import { resolveEvolutionCredentials } from "@/lib/providers/evolution";
import { requiredEnv } from "@/lib/providers/types";
import { WHATSAPP_PROVIDERS } from "@/lib/whatsappAvailability";
import {
  isMappedIdentifier,
  type ProviderTemplateMapping,
} from "@/lib/providers/whatsappTemplateBinding";

/**
 * اكتشاف وجهات رمز الاستعادة لحساب داخل شركة المضيف (spec B3، D3).
 *
 * A channel is offered only when BOTH sides can deliver it now: the account
 * has a destination of its own (`profiles.email` / `profiles.phone` — never
 * the renter record, D3) and the company has a working sender for it. Anything
 * else is hidden, so the screen never offers a channel that would silently
 * drop the code.
 */

/** جمهور صفحة الاستعادة: موظف الشركة أو المستأجر. */
export type ResetAudience = "staff" | "renter";

/** رمز قالب واتساب المعتمد لرمز الاستعادة في `notification_templates`. */
export const RESET_CODE_TEMPLATE_CODE = "password-reset-code";

/** الحساب المؤهَّل لاستلام رمز الاستعادة. */
export interface ResetAccount {
  id: string;
  email: string | null;
  phone: string | null;
  locale: LocaleCode;
}

/** مسار إرسال واتساب جاهز لرمز الاستعادة. */
export type WhatsAppResetRoute =
  | { provider: "evolution_api"; config: Json; from: string | null; instanceName: string }
  | {
      provider: "whatsapp_cloud_api";
      config: Json;
      from: string | null;
      mapping: ProviderTemplateMapping;
    };

/** متغيّرات رسالة الاستعادة التي يملأها المُرسِل؛ قالب يطلب غيرها لا يمكن إرساله. */
export const RESET_TEMPLATE_VARIABLES: ReadonlySet<string> = new Set([
  "code",
  "company_name",
  "minutes",
]);

/**
 * يتحقق محلياً أن مسار واتساب يستطيع إرسال رمز الاستعادة، ويرمي بسبب الخلل: لـ Evolution
 * بيانات الدخول والعنوان، ولـ Cloud مراجع بيانات الدخول واسم قالب معتمد يحمل `code` ولا
 * يطلب متغيّراً لا يملؤه المُرسِل.
 *
 * Shared by channel discovery and the sender's preflight, so a channel that
 * is offered is a channel the send accepts locally: a reset message without
 * the code is useless, and a missing credential or variable fails the send
 * before the provider is reached.
 */
export function assertResetRouteReady(route: WhatsAppResetRoute): void {
  if (route.provider === "evolution_api") {
    resolveEvolutionCredentials(route.config);
    return;
  }
  assertCloudResetRouteReady(route.config, route.mapping);
}

/**
 * يتحقق من مسار Cloud: مراجع بيانات الدخول وربط القالب كما في `assertResetRouteReady`.
 */
function assertCloudResetRouteReady(config: Json, mapping: ProviderTemplateMapping): void {
  requiredEnv(config, "phone_number_id_env");
  requiredEnv(config, "secret_env");
  const keys = mapping.provider_param_keys ?? [];
  if (
    !isMappedIdentifier(mapping.provider_template_name) ||
    !keys.includes("code") ||
    !keys.every((key) => RESET_TEMPLATE_VARIABLES.has(key))
  ) {
    throw new Error("The reset WhatsApp template is not mapped with the code parameter only.");
  }
}

/** القنوات التي تستطيع الشركة الإرسال عليها الآن. */
export interface CompanyResetChannels {
  email: boolean;
  whatsapp: WhatsAppResetRoute | null;
}

/**
 * وجهة حقيقية لقناة: القناة والعنوان الفعلي (لا يغادر الخادم).
 *
 * No mask lives here: the screen's hint is built from the typed identifier
 * (`identifierHints`), so the stored contact never shapes what is shown.
 */
export interface AccountDestination {
  channel: ResetChannel;
  address: string;
}

/**
 * يقرأ الحساب النشط بالمعرّف إن كان من الجمهور الصحيح، أو null.
 *
 * Staff pages accept only accounts without a renter link and the portal only
 * accounts with one, so a renter's identifier on the staff page answers like
 * an unknown account (B2) rather than revealing it exists elsewhere. The send
 * step reloads through here too, so a profile deactivated after step 1 never
 * receives a code.
 */
export async function loadResetAccountById(
  db: SupabaseClient<Database>,
  userId: string,
  audience: ResetAudience,
): Promise<ResetAccount | null> {
  const { data, error } = await db
    .from("profiles")
    .select("id, email, phone, tenant_id, is_active, preferred_locale")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error(`profiles read failed: ${error.message}`);
  if (!data || !data.is_active) return null;
  const isRenter = data.tenant_id !== null;
  if (isRenter !== (audience === "renter")) return null;
  return { id: data.id, email: data.email, phone: data.phone, locale: data.preferred_locale };
}

/**
 * يحلّ المعرّف المكتوب إلى حساب نشط من الجمهور الصحيح داخل شركة المضيف، أو null.
 */
export async function loadResetAccount(
  db: SupabaseClient<Database>,
  identifier: string,
  audience: ResetAudience,
): Promise<ResetAccount | null> {
  const accountId = await resolveAccountId(db, identifier);
  return accountId ? loadResetAccountById(db, accountId, audience) : null;
}

/**
 * يخبر هل للشركة مُرسِل بريد محسوم الآن.
 *
 * A resolution failure counts as "no sender": hiding the channel is safer than
 * offering one whose send would fail after the code was issued.
 */
async function companyCanEmail(companyId: string): Promise<boolean> {
  try {
    const sender = await resolveEmailSender({ companyId, locale: "ar" });
    return sender.providers.length > 0;
  } catch (error) {
    console.error("[password-reset] email sender resolution failed:", error);
    return false;
  }
}

/**
 * يقرأ مزوّد واتساب المفعّل للشركة إن كان يستطيع إرسال رمز الاستعادة الآن.
 *
 * Only two providers qualify (B3): Evolution with a connected QR session, and
 * the Cloud API when an approved `password-reset-code` template is mapped.
 * Postora and Twilio cannot carry free text outside a service window and have
 * no mapping for this template, so they hide the channel.
 */
async function companyWhatsAppRoute(
  db: SupabaseClient<Database>,
  companyId: string,
): Promise<WhatsAppResetRoute | null> {
  const [enabled, hidden] = await Promise.all([
    db.rpc("module_enabled", { _key: "whatsapp" }),
    loadHiddenIntegrations(db),
  ]);
  if (enabled.error) throw new Error(`module_enabled failed: ${enabled.error.message}`);
  if (!enabled.data) return null;

  const { data: configs, error } = await db
    .from("provider_configs")
    .select("provider, config, from_whatsapp")
    .eq("is_enabled", true)
    .in("provider", [...WHATSAPP_PROVIDERS]);
  if (error) throw new Error(`provider_configs read failed: ${error.message}`);
  const config = WHATSAPP_PROVIDERS.map((name) =>
    (configs ?? []).find((row) => row.provider === name),
  ).find((row) => row !== undefined && !hidden.has(integrationKeyForProviderConfig(row.provider)));
  if (!config) return null;

  if (config.provider === "evolution_api") {
    const connection = await loadQrConnection(db, companyId);
    if (connection?.status !== "connected" || !connection.instance_name) return null;
    return usableRoute({
      provider: "evolution_api",
      config: config.config,
      from: config.from_whatsapp,
      instanceName: connection.instance_name,
    });
  }

  if (config.provider === "whatsapp_cloud_api") {
    const mapping = await db
      .from("notification_templates")
      .select(
        "allow_freeform, provider_language_code, provider_param_keys, provider_template_name, twilio_content_sid, twilio_variable_keys",
      )
      .eq("code", RESET_CODE_TEMPLATE_CODE)
      .maybeSingle();
    if (mapping.error) throw new Error(`template mapping read failed: ${mapping.error.message}`);
    if (!mapping.data) return null;
    return usableRoute({
      provider: "whatsapp_cloud_api",
      config: config.config,
      from: config.from_whatsapp,
      mapping: mapping.data,
    });
  }
  return null;
}

/**
 * يعيد المسار إن قبله فحص الإرسال المحلي، وإلا null مع رمز ثابت في السجل.
 *
 * A route the send would refuse is hidden; the reason may name a company
 * setting, so only a fixed code is logged.
 */
function usableRoute(route: WhatsAppResetRoute): WhatsAppResetRoute | null {
  try {
    assertResetRouteReady(route);
    return route;
  } catch {
    console.warn("[password-reset] WHATSAPP_RESET_ROUTE_UNUSABLE");
    return null;
  }
}

/**
 * يقرأ القنوات التي تستطيع الشركة إرسال رمز الاستعادة عليها الآن.
 */
export async function loadCompanyResetChannels(
  db: SupabaseClient<Database>,
  companyId: string,
): Promise<CompanyResetChannels> {
  const [email, whatsapp] = await Promise.all([
    companyCanEmail(companyId),
    companyWhatsAppRoute(db, companyId),
  ]);
  return { email, whatsapp };
}

/**
 * يقرأ قناة واحدة فقط من قنوات الشركة، للخطوة التي اختار فيها الشخص قناته.
 *
 * The send step needs nothing about the other channel, and resolving it
 * anyway would add provider lookups (and their latency) a decoy never makes.
 */
export async function loadCompanyResetChannel(
  db: SupabaseClient<Database>,
  companyId: string,
  channel: ResetChannel,
): Promise<CompanyResetChannels> {
  return channel === "email"
    ? { email: await companyCanEmail(companyId), whatsapp: null }
    : { email: false, whatsapp: await companyWhatsAppRoute(db, companyId) };
}

/**
 * يعيد قائمة القنوات المفعّلة للشركة، بالترتيب الثابت بريد ثم واتساب.
 */
export function enabledResetChannels(company: CompanyResetChannels): ResetChannel[] {
  const channels: ResetChannel[] = [];
  if (company.email) channels.push("email");
  if (company.whatsapp) channels.push("whatsapp");
  return channels;
}

/**
 * يبني وجهات الحساب الحقيقية المتاحة على قنوات الشركة المفعّلة.
 *
 * Synthetic GoTrue addresses never count as an email (B3). WhatsApp is offered
 * only for a number that normalizes to a Kuwaiti E.164 mobile, and that
 * normalized form is the address handed to the provider, so a free-text
 * `profiles.phone` never reaches a send that would silently fail.
 */
export function accountDestinations(
  account: ResetAccount,
  company: CompanyResetChannels,
): AccountDestination[] {
  const destinations: AccountDestination[] = [];
  if (company.email && isDeliverableEmail(account.email)) {
    destinations.push({ channel: "email", address: account.email.trim() });
  }
  const phone = kuwaitE164(account.phone);
  if (company.whatsapp && phone) {
    destinations.push({ channel: "whatsapp", address: phone });
  }
  return destinations;
}
