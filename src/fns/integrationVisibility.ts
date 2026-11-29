import { createServerFn } from "@tanstack/react-start";

import { companyClient } from "@/company/companyClient.server";
import { requireRequestCompany } from "@/company/requestCompany.server";
import { loadVisibleIntegrations } from "@/company/requireIntegration";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { IntegrationKey } from "@/lib/integrationCatalog";

/**
 * يجلب قائمة مفاتيح التكاملات الظاهرة للشركة الحالية (للموظف أو المستأجر المصادق).
 *
 * Uses `companyClient` for the request company so both staff and portal
 * renters can determine which integrations are visible without exposing
 * platform-only tables.
 */
export const getVisibleIntegrations = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async (): Promise<IntegrationKey[]> => {
    const company = requireRequestCompany();
    const db = companyClient(company.id);
    return loadVisibleIntegrations(db);
  });
