import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { PlatformIntegrationRow } from "@/integrations/supabase/database.types";
import {
  INTEGRATION_KEYS,
  integrationKeyForGateway,
  integrationKeyForProviderConfig,
  integrationKeyForWhatsappMethod,
  type IntegrationKey,
} from "@/lib/integrationCatalog";

import { requirePlatformAdmin } from "./requirePlatformAdmin.server";

/**
 * مخطط تعديل حالة إظهار أو إخفاء تكامل على مستوى المنصة.
 */
export const setIntegrationVisibilitySchema = z.object({
  key: z.enum(INTEGRATION_KEYS),
  visible: z.boolean(),
});

/** مدخل تعديل حالة إظهار التكامل. */
export type SetIntegrationVisibilityInput = z.infer<typeof setIntegrationVisibilitySchema>;

/** حالة إظهار تكامل مع عدد الشركات التي تستخدمه فعلياً. */
export type PlatformIntegrationStatus = PlatformIntegrationRow & { company_count: number };

/**
 * يرتّب صفوف `platform_integrations` وفق ترتيب الكتالوج ويملأ أي صف غائب بقيمة `visible: false` (إغلاق آمن).
 */
function normalizeIntegrationRows(
  rows: readonly PlatformIntegrationRow[],
): PlatformIntegrationRow[] {
  const byKey = new Map<IntegrationKey, PlatformIntegrationRow>();
  for (const row of rows) {
    byKey.set(row.key, row);
  }
  return INTEGRATION_KEYS.map(
    (key) =>
      byKey.get(key) ?? {
        key,
        visible: false,
        updated_by: null,
        updated_at: new Date(0).toISOString(),
      },
  );
}

/**
 * يضيف معرّف شركة إلى مجموعة الشركات المستخدمة لمفتاح تكامل محدّد.
 */
function recordCompanyUsage(
  usage: Map<IntegrationKey, Set<string>>,
  key: IntegrationKey,
  companyId: string,
): void {
  let set = usage.get(key);
  if (!set) {
    set = new Set<string>();
    usage.set(key, set);
  }
  set.add(companyId);
}

/**
 * يحسب عدد الشركات التي لديها إعداد مفعّل أو نشط لكل تكامل عبر جداول التكاملات الأربعة.
 */
async function countCompanyUsage(): Promise<Map<IntegrationKey, number>> {
  const [gatewaysRes, providersRes, gmailRes, whatsappRes] = await Promise.all([
    supabaseAdmin.from("gateway_connections").select("company_id, provider").eq("is_active", true),
    supabaseAdmin.from("provider_configs").select("company_id, provider").eq("is_enabled", true),
    supabaseAdmin.from("gmail_connections").select("company_id"),
    supabaseAdmin.from("whatsapp_connections").select("company_id, method").eq("is_active", true),
  ]);

  if (gatewaysRes.error) {
    throw new Error(`gateway_connections usage count failed: ${gatewaysRes.error.message}`);
  }
  if (providersRes.error) {
    throw new Error(`provider_configs usage count failed: ${providersRes.error.message}`);
  }
  if (gmailRes.error) {
    throw new Error(`gmail_connections usage count failed: ${gmailRes.error.message}`);
  }
  if (whatsappRes.error) {
    throw new Error(`whatsapp_connections usage count failed: ${whatsappRes.error.message}`);
  }

  const usage = new Map<IntegrationKey, Set<string>>();

  for (const row of gatewaysRes.data ?? []) {
    recordCompanyUsage(usage, integrationKeyForGateway(row.provider), row.company_id);
  }
  for (const row of providersRes.data ?? []) {
    recordCompanyUsage(usage, integrationKeyForProviderConfig(row.provider), row.company_id);
  }
  for (const row of gmailRes.data ?? []) {
    recordCompanyUsage(usage, "gmail", row.company_id);
  }
  for (const row of whatsappRes.data ?? []) {
    recordCompanyUsage(usage, integrationKeyForWhatsappMethod(row.method), row.company_id);
  }

  const counts = new Map<IntegrationKey, number>();
  for (const [key, companies] of usage) {
    counts.set(key, companies.size);
  }
  return counts;
}

/**
 * يسرد حالة إظهار جميع التكاملات على مستوى المنصة مع عدد الشركات المستخدمة لكل منها.
 */
export async function platformListIntegrations(): Promise<PlatformIntegrationStatus[]> {
  await requirePlatformAdmin();

  const { data, error } = await supabaseAdmin
    .from("platform_integrations")
    .select("*")
    .order("key");

  if (error) {
    throw new Error(`platform_integrations lookup failed: ${error.message}`);
  }

  const counts = await countCompanyUsage();
  return normalizeIntegrationRows(data ?? []).map((row) => ({
    ...row,
    company_count: counts.get(row.key) ?? 0,
  }));
}

/**
 * يحدّث حالة إظهار أو إخفاء تكامل محدّد على مستوى المنصة عبر RPC ذرية مع سجل التدقيق.
 *
 * `requirePlatformAdmin()` runs before any database read or write (SC-015).
 */
export async function platformSetIntegrationVisibility(
  input: SetIntegrationVisibilityInput,
): Promise<PlatformIntegrationRow> {
  const { userId: actorId } = await requirePlatformAdmin();
  const { key, visible } = setIntegrationVisibilitySchema.parse(input);

  const { data, error } = await supabaseAdmin
    .rpc("platform_set_integration_visibility", {
      _key: key,
      _visible: visible,
      _actor: actorId,
    })
    .single();

  if (error || !data) {
    throw new Error(
      `platform_set_integration_visibility(${key}) failed: ${error?.message ?? "no row returned"}`,
    );
  }

  return data;
}
