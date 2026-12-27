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
 * يجلب صفحة من دفعات الوحدة عبر RPC `unit_payments` مع عدّ دقيق؛ الدالة تعمل
 * بحقوق المنادي فيبقى RLS حارس الشركة الوحيد. في المسار العادي يرافق العدّ
 * الدقيق الطلب نفسه فلا يخترع المرقّم إجمالاً، أما استرداد خطأ النطاق
 * (`416`/`PGRST103`) فقد يستعمل طلب `HEAD` مستقلاً للعدّ كما في
 * `src/lib/pagedRangeRecovery.ts:137-149`.
 *
 * الترتيب المعروض ليس من مسؤولية الدالة: الطلب الخارجي (`created_at DESC,
 * id DESC` قبل `.range`) يرتّب الصفوف قبل تحديد النطاق، بينما `UNION` داخل
 * الدالة قد يفرز داخلياً لإزالة تكرار معرّفات الدفعات — ذلك إزالة تكرار لا
 * ترتيب عرض.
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
