import { useCallback } from "react";

import { Pager, TableState } from "@/components/admin/Phase2Ui";
import { SortableHead, useTableSort } from "@/components/admin/SortableTable";
import {
  UNIT_HISTORY_PAGE_SIZE,
  useUnitHistoryPage,
} from "@/components/admin/unit-detail/useUnitHistoryPage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@/components/ui/table";
import { useInvoices } from "@/hooks/useInvoices";
import { useI18n } from "@/i18n/provider";
import { unitInvoiceSortValue } from "@/lib/adminTableSortValues";
import { formatAmount } from "@/lib/money";

/** جذر مفاتيح استعلامات الفواتير في `removeQueries` عند تصحيح العدد بعد التقليص. */
const INVOICES_CACHE_ROOT = ["invoices"] as const;

/**
 * يطابق مفاتيح صفحات فواتير هذه الوحدة غير المرشّحة (`lineUnitId` وحده) فقط،
 * لأن تصحيح العدد بعد التقليص يخصّ تبويب الوحدة وحده؛ شاشة الفواتير الرئيسية
 * قد تحمل مفاتيح للوحدة نفسها بمرشّحات أخرى (`unitId` أو `state` أو بحث أو
 * فترة أو خصام أو عقار أو عقد أو `fetchAll`)، وحذفها يُبطل ذاكرة طازجة لا
 * علاقة لها بالتصحيح. `fetchAll` و`search` قيمتان افتراضيتان في مفتاح
 * `useInvoices` (`false` و`""`)، لذا يقبلهما الشرط بشكليهما. عند تمرير
 * `excludePage` تُستثنى الصفحة المحمّلة طازجةً من الإخلاء.
 */
function isUnitInvoicesPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  excludePage?: number,
): boolean {
  if (queryKey[0] !== INVOICES_CACHE_ROOT[0]) return false;
  const keyParams = queryKey[1];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  if (excludePage !== undefined && filters.page === excludePage) return false;
  return (
    filters.lineUnitId === unitId &&
    filters.pageSize === UNIT_HISTORY_PAGE_SIZE &&
    filters.contractId === undefined &&
    filters.disputed === undefined &&
    !filters.fetchAll &&
    filters.overdue === undefined &&
    filters.periodMonth === undefined &&
    filters.periodYear === undefined &&
    filters.propertyId === undefined &&
    (filters.search === undefined || filters.search === "") &&
    filters.state === undefined &&
    filters.tenantId === undefined &&
    filters.unitId === undefined
  );
}

/**
 * تبويب فواتير الوحدة: ترقيم خادمي من 50 صف مرشّحة ببنود الفواتير مع فرز محلي للصفحة.
 *
 * The filter rides on `invoice_items.unit_id`, so a consolidated invoice with a
 * NULL header unit still lists here once per unit it touches; the embed is
 * stripped by the hook before these rows arrive. Page and kept count are owned
 * by `UnitHistoryTabs` so they survive tab switches.
 */
export function UnitInvoicesTab({
  unitId,
  enabled,
  page,
  onPageChange,
  keptCountState,
}: {
  unitId: string;
  enabled: boolean;
  page: number;
  onPageChange: (page: number) => void;
  keptCountState: [number | null, (count: number | null) => void];
}) {
  return (
    <UnitInvoicesTabContent
      key={`${unitId}:${enabled ? "1" : "0"}`}
      unitId={unitId}
      enabled={enabled}
      page={page}
      setPage={onPageChange}
      keptCountState={keptCountState}
    />
  );
}

/**
 * محتوى تبويب الفواتير المعزول بوحدة وصلاحية، ويحتفظ بآخر عدد صفوف ناجح.
 */
function UnitInvoicesTabContent({
  unitId,
  enabled,
  page,
  setPage,
  keptCountState,
}: {
  unitId: string;
  enabled: boolean;
  page: number;
  setPage: (page: number) => void;
  keptCountState: [number | null, (count: number | null) => void];
}) {
  const { t } = useI18n();
  const invoices = useInvoices(
    { lineUnitId: unitId, page, pageSize: UNIT_HISTORY_PAGE_SIZE },
    enabled,
  );
  // Memoized so `useUnitHistoryPage`'s eviction effect keeps stable
  // dependencies across renders instead of re-running on every one.
  const matchesKey = useCallback(
    (queryKey: readonly unknown[], excludePage?: number) =>
      isUnitInvoicesPageKey(queryKey, unitId, excludePage),
    [unitId],
  );
  const pageState = useUnitHistoryPage(invoices, {
    enabled,
    page,
    setPage,
    cacheRootKey: INVOICES_CACHE_ROOT,
    matchesKey,
    keptCountState,
  });

  if (!enabled) {
    return <p className="p-6 text-base text-muted-foreground">{t("common.notAuthorized")}</p>;
  }

  return (
    <UnitInvoicesTable
      rows={pageState.rows}
      page={page}
      setPage={setPage}
      loading={pageState.loading}
      error={!pageState.loading && invoices.isError}
      empty={!pageState.loading && !invoices.isError && pageState.rows.length === 0}
      onRetry={pageState.retry}
      pagerCount={pageState.pagerCount}
      showBackToFirstPage={pageState.showBackToFirstPage}
      onBackToFirstPage={pageState.returnToFirstPage}
    />
  );
}

/**
 * جدول فواتير الصفحة المحمّلة مع فرز محلي لا يعيد الجلب ولا يلمس حالة الترقيم.
 *
 * The sort state deliberately lives in this child rather than beside the
 * useInvoices call above: a header click re-renders only the table, so the
 * paged query keeps its identity and no extra request is recorded.
 */
function UnitInvoicesTable({
  rows,
  page,
  setPage,
  loading,
  error,
  empty,
  onRetry,
  pagerCount,
  showBackToFirstPage,
  onBackToFirstPage,
}: {
  rows: Array<{
    id: string;
    code: string;
    period_year: number;
    period_month: number;
    state: string;
    total: number | string | null;
    balance: number | string | null;
  }>;
  page: number;
  setPage: (page: number) => void;
  loading: boolean;
  error: boolean;
  empty: boolean;
  onRetry: () => void;
  pagerCount: number | null;
  showBackToFirstPage: boolean;
  onBackToFirstPage: () => void;
}) {
  const { t, locale } = useI18n();
  const { sort, toggle, sorted: sortedInvoices } = useTableSort(rows, unitInvoiceSortValue);

  return (
    <>
      <div className="overflow-hidden rounded-xl border bg-card">
        <TableState loading={loading} error={error} empty={empty} onRetry={onRetry}>
          <Table>
            <TableHeader>
              <TableRow>
                <SortableHead sortKey="code" sort={sort} toggle={toggle}>
                  {t("common.code")}
                </SortableHead>
                <SortableHead sortKey="period" sort={sort} toggle={toggle}>
                  {t("invoices.period")}
                </SortableHead>
                <SortableHead sortKey="state" sort={sort} toggle={toggle}>
                  {t("common.status")}
                </SortableHead>
                <SortableHead sortKey="total" sort={sort} toggle={toggle}>
                  {t("invoices.total")}
                </SortableHead>
                <SortableHead sortKey="balance" sort={sort} toggle={toggle}>
                  {t("invoices.balance")}
                </SortableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedInvoices.map((invoice) => (
                <TableRow key={invoice.id}>
                  <TableCell className="font-mono text-xs">{invoice.code}</TableCell>
                  <TableCell>
                    {invoice.period_year}-{String(invoice.period_month).padStart(2, "0")}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{invoice.state}</Badge>
                  </TableCell>
                  <TableCell>{formatAmount(invoice.total ?? 0, locale)}</TableCell>
                  <TableCell>{formatAmount(invoice.balance ?? 0, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableState>
      </div>
      {pagerCount !== null && (
        <Pager page={page} pageSize={UNIT_HISTORY_PAGE_SIZE} count={pagerCount} setPage={setPage} />
      )}
      {showBackToFirstPage && (
        <Button variant="outline" size="sm" onClick={onBackToFirstPage}>
          {t("common.backToFirstPage")}
        </Button>
      )}
    </>
  );
}
