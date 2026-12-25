import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

/** حجم صفحة سجل الوحدة الثابت على الخادم لكل التبويبات الثلاثة. */
export const UNIT_HISTORY_PAGE_SIZE = 50;

/** الشكل الذي تعيده خطّافات قوائم سجل الوحدة لكل صفحة. */
interface UnitHistoryPageData<Row> {
  items: Row[];
  count: number;
}

export interface UnitHistoryPageState<Row> {
  loading: boolean;
  rows: Row[];
  pagerCount: number | null;
  showBackToFirstPage: boolean;
  retry: () => void;
  returnToFirstPage: () => void;
}

/**
 * يدير احتساب صفحة واحدة من قوائم سجل الوحدة ويصحّح العدد بعد التقليص.
 *
 * Mirrors `RenterPaymentsPanel`: the last successful count survives a failed
 * page only while that page still exists in it — that is what prevents a
 * failed page 2 rendering as "2 / 1". When a smaller successful count arrives,
 * cached pages of the same scope are removed BEFORE the page moves to the last
 * valid one, so the corrected page is re-requested fresh instead of served
 * stale. The page number itself is OWNED by the calling tab (and passed in) so
 * the pager, the query key and the eviction logic share one source of truth.
 */
export function useUnitHistoryPage<Row>(
  query: UseQueryResult<UnitHistoryPageData<Row>>,
  options: {
    /** هل يجوز للمستخدم قراءة هذه القائمة أصلاً؛ الإيقاف يُخفي الصفوف والعدّ المخبأ. */
    enabled: boolean;
    /** الصفحة الحالية المملوكة للتبويب؛ تُمرَّر إلى الاستعلام والمرقِّم معاً. */
    page: number;
    /** ينقل ملكية تغيير الصفحة إلى التبويب (زرّا التالي/السابق والعودة للأولى). */
    setPage: (page: number) => void;
    /** جذر مفتاح الاستعلام في `removeQueries` (مثل `["contracts"]`). */
    cacheRootKey: readonly string[];
    /** يطابق مفاتيح صفحات هذا النطاق وحده، فلا تُبطَل ذاكرة قوائم أخرى. */
    matchesKey: (queryKey: readonly unknown[]) => boolean;
  },
): UnitHistoryPageState<Row> {
  const { enabled, page, setPage, cacheRootKey, matchesKey } = options;
  const queryClient = useQueryClient();
  const [keptCount, setKeptCount] = useState<number | null>(null);

  const successCount = enabled && query.isSuccess ? query.data.count : null;
  const lastValidPage =
    successCount === null ? null : Math.max(1, Math.ceil(successCount / UNIT_HISTORY_PAGE_SIZE));
  const pageOutOfRange = lastValidPage !== null && page > lastValidPage;

  /**
   * يحتفظ بآخر عدد ناجح ليبقى ترقيم الصفحة الفاشلة متسقاً مع الصفحات التي كانت موجودة فعلاً.
   */
  useEffect(() => {
    if (successCount !== null && successCount !== keptCount) setKeptCount(successCount);
  }, [successCount, keptCount]);

  /**
   * يحذف صفحات النطاق المخبّأة قبل نقل الصفحة إلى آخر صفحة صالحة حتى لا تُخدم صفحة تقليصت من الذاكرة.
   */
  useEffect(() => {
    if (pageOutOfRange && lastValidPage !== null) {
      queryClient.removeQueries({
        queryKey: cacheRootKey,
        predicate: (cached) => matchesKey(cached.queryKey),
      });
      setPage(lastValidPage);
    }
  }, [pageOutOfRange, lastValidPage, setPage, queryClient, cacheRootKey, matchesKey]);

  const loading = pageOutOfRange || Boolean(query.isPending || query.isLoading);
  const rows = !loading && !query.isError ? (query.data?.items ?? []) : [];
  const activeCount = successCount ?? keptCount;
  const pagerCount =
    !loading &&
    activeCount !== null &&
    activeCount > 0 &&
    page <= Math.max(1, Math.ceil(activeCount / UNIT_HISTORY_PAGE_SIZE))
      ? activeCount
      : null;
  const showBackToFirstPage = !loading && query.isError && page > 1;

  /**
   * يعيد تحميل الصفحة الحالية بعد فشل قراءتها دون تعديل أي بيانات مالية.
   */
  function retry() {
    void query.refetch();
  }

  /**
   * يعيد العرض إلى الصفحة الأولى بعد فشل تحميل صفحة لاحقة.
   */
  function returnToFirstPage() {
    setPage(1);
  }

  return { loading, rows, pagerCount, showBackToFirstPage, retry, returnToFirstPage };
}
