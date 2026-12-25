import { useQuery } from "@tanstack/react-query";

import { FINANCE_QUERY_OPTIONS } from "@/hooks/financeQueryOptions";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/database.types";
import { executePagedRangeQuery } from "@/lib/pagedRangeRecovery";

export interface UnitPaymentListParams {
  /** معرّف الوحدة؛ القيمة الفارغة تعطّل الاستعلام كله. */
  unitId: string | null;
  page?: number;
  pageSize?: number;
}

/**
 * يجلب صفحة من دفعات الوحدة عبر RPC `unit_payments` مع عدّ دقيق وترتيب حتمي.
 *
 * The RPC unions payments linked directly to the unit with payments allocated
 * to its invoice lines (migration 361) and runs under the caller's rights, so
 * RLS stays the only Company gate. `created_at DESC, id DESC` before `.range`
 * keeps every offset boundary deterministic; the exact count rides the same
 * request so the pager never invents a total. `PGRST103` after page one is
 * recovered through the shared paged-range helper rather than surfacing as a
 * failed page.
 */
export function useUnitPayments(params: UnitPaymentListParams, enabled = true) {
  const { unitId, page = 1, pageSize = 50 } = params;
  return useQuery({
    // Under the `payments` root so financial writes invalidate this list with
    // the rest of the payments views; `unit` separates it from the Renter list.
    queryKey: ["payments", "unit", { unitId, page, pageSize }],
    enabled: Boolean(unitId) && enabled,
    ...FINANCE_QUERY_OPTIONS,
    queryFn: async () => {
      const from = (page - 1) * pageSize;
      const { rows, count } = await executePagedRangeQuery<Tables<"payments">>({
        from,
        buildRangeQuery: () =>
          supabase
            .rpc("unit_payments", { p_unit_id: unitId! }, { count: "exact" })
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, from + pageSize - 1),
        buildHeadQuery: () =>
          supabase.rpc("unit_payments", { p_unit_id: unitId! }, { count: "exact", head: true }),
      });
      return { items: rows, count };
    },
  });
}
