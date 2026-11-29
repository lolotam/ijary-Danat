import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useAuth } from "@/auth/AuthProvider";
import { getVisibleIntegrations } from "@/fns/integrationVisibility";
import type { IntegrationKey } from "@/lib/integrationCatalog";

/** مفتاح الاستعلام لحالة إظهار التكاملات على مستوى المنصة. */
export const INTEGRATION_VISIBILITY_QUERY_KEY = ["integration-visibility"] as const;

/** مدة صلاحية الكاش لحالة إظهار التكاملات (60 ثانية). */
export const INTEGRATION_VISIBILITY_STALE_TIME_MS = 60_000;

/**
 * يقرأ حالة إظهار التكاملات من الخادم ويوفر دالة `isVisible` بإغلاق آمن أثناء التحميل أو الخطأ.
 *
 * While loading or when the query errors, `isVisible(key)` returns `false`
 * (fail closed) so hidden integrations never flash in the company UI.
 */
export function useIntegrationVisibility() {
  const { user } = useAuth();

  const query = useQuery({
    queryKey: INTEGRATION_VISIBILITY_QUERY_KEY,
    enabled: Boolean(user?.id),
    queryFn: (): Promise<IntegrationKey[]> => getVisibleIntegrations(),
    staleTime: INTEGRATION_VISIBILITY_STALE_TIME_MS,
  });

  const visibleSet = useMemo(
    () => (query.data && !query.isError ? new Set<IntegrationKey>(query.data) : null),
    [query.data, query.isError],
  );

  const isVisible = useMemo(
    () => (key: IntegrationKey) => (visibleSet ? visibleSet.has(key) : false),
    [visibleSet],
  );

  return {
    ...query,
    visibleKeys: query.data,
    isVisible,
  };
}
