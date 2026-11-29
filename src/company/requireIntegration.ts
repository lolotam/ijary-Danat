import type { SupabaseClient } from "@supabase/supabase-js";

import { CompanyContextError } from "@/company/errors";
import type { Database } from "@/integrations/supabase/database.types";
import { INTEGRATION_KEYS, isIntegrationKey, type IntegrationKey } from "@/lib/integrationCatalog";

/**
 * يتحقق على الخادم من ظهور التكامل على مستوى المنصة ويرمي `INTEGRATION_HIDDEN` عند إخفائه.
 *
 * Calls `public.integration_visible(_key)` via the provided Supabase client so
 * the database remains authoritative (unknown keys fail closed to false).
 */
export async function requireIntegrationVisible(
  db: Pick<SupabaseClient<Database>, "rpc">,
  key: IntegrationKey,
): Promise<void> {
  const { data: visible, error } = await db.rpc("integration_visible", { _key: key });
  if (error) {
    throw new Error(`integration_visible(${key}) failed: ${error.message}`);
  }
  if (!visible) {
    throw new CompanyContextError("INTEGRATION_HIDDEN", undefined, { integrationKey: key });
  }
}

/**
 * يجلب مجموعة التكاملات المخفية على مستوى المنصة مع الإغلاق الآمن عند فشل الاستعلام.
 *
 * When `integration_visibility()` errors, every key in `INTEGRATION_KEYS` is
 * treated as hidden so no hidden integration can leak through on transient DB
 * errors. Any catalogue key omitted by the RPC is also treated as hidden.
 */
export async function loadHiddenIntegrations(
  db: Pick<SupabaseClient<Database>, "rpc">,
): Promise<Set<IntegrationKey>> {
  const { data, error } = await db.rpc("integration_visibility");
  if (error || !data) {
    return new Set(INTEGRATION_KEYS);
  }

  const visibleKeys = new Set<IntegrationKey>();
  for (const row of data) {
    if (isIntegrationKey(row.key) && row.visible) {
      visibleKeys.add(row.key);
    }
  }

  const hidden = new Set<IntegrationKey>();
  for (const key of INTEGRATION_KEYS) {
    if (!visibleKeys.has(key)) {
      hidden.add(key);
    }
  }
  return hidden;
}

/**
 * يعيد قائمة مفاتيح التكاملات الظاهرة على مستوى المنصة وفق ترتيب الكتالوج.
 */
export async function loadVisibleIntegrations(
  db: Pick<SupabaseClient<Database>, "rpc">,
): Promise<IntegrationKey[]> {
  const hidden = await loadHiddenIntegrations(db);
  return INTEGRATION_KEYS.filter((key) => !hidden.has(key));
}
