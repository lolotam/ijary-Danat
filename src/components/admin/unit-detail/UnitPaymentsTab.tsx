import { useCallback } from "react";

import { Pager, TableState } from "@/components/admin/Phase2Ui";
import { SortableHead, useTableSort } from "@/components/admin/SortableTable";
import {
  UNIT_HISTORY_PAGE_SIZE,
  useUnitHistoryPage,
} from "@/components/admin/unit-detail/useUnitHistoryPage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormattedDate } from "@/components/ui/formatted-date";
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@/components/ui/table";
import { useUnitPayments } from "@/hooks/useUnitPayments";
import { useI18n } from "@/i18n/provider";
import { unitPaymentSortValue } from "@/lib/adminTableSortValues";
import { formatAmount } from "@/lib/money";
import { paymentStatusTone } from "@/lib/statusTone";
import type { Tables } from "@/integrations/supabase/database.types";

/**
 * جذر مفاتيح سجل دفعات الوحدة (RPC `unit_payments`) في `removeQueries`؛ مقطع
 * `unit` يفصله عن بقية مفاتيح المدفوعات حتى لا تمس الإحالة قوائم أخرى.
 */
const PAYMENTS_UNIT_CACHE_ROOT = ["payments", "unit"] as const;

/**
 * يطابق مفتاح استعلام صفحة دفعات هذه الوحدة (RPC `unit_payments`) فقط، لأن
 * تصحيح العدد بعد التقليص يخصّ صفحات هذه الوحدة وحدها؛ حذف مفاتيح قائمة المدفوعات
 * الأخرى أو لوحدة أخرى يُبطل ذاكرة طازجة لا علاقة لها بالتصحيح. عند تمرير
 * `excludePage` تُستثنى الصفحة المحمّلة طازجةً من الإخلاء.
 */
function isUnitPaymentsPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  excludePage?: number,
): boolean {
  if (queryKey[0] !== PAYMENTS_UNIT_CACHE_ROOT[0] || queryKey[1] !== PAYMENTS_UNIT_CACHE_ROOT[1])
    return false;
  const keyParams = queryKey[2];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  if (excludePage !== undefined && filters.page === excludePage) return false;
  return filters.unitId === unitId && filters.pageSize === UNIT_HISTORY_PAGE_SIZE;
}

/**
 * تبويب دفعات الوحدة: ترقيم خادمي من 50 صف عبر RPC الاتحاد مع فرز محلي للصفحة.
 *
 * The RPC unions directly-linked payments with those allocated to the unit's
 * invoice lines, so a consolidated payment appears once at its full amount on
 * every unit its invoice touches. Page and kept count are owned by
 * `UnitHistoryTabs` so they survive tab switches.
 */
export function UnitPaymentsTab({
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
    <UnitPaymentsTabContent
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
 * محتوى تبويب الدفعات المعزول بوحدة وصلاحية، ويحتفظ بآخر عدد صفوف ناجح.
 */
function UnitPaymentsTabContent({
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
  const payments = useUnitPayments({ unitId, page, pageSize: UNIT_HISTORY_PAGE_SIZE }, enabled);
  // Memoized so `useUnitHistoryPage`'s eviction effect keeps stable
  // dependencies across renders instead of re-running on every one.
  const matchesKey = useCallback(
    (queryKey: readonly unknown[], excludePage?: number) =>
      isUnitPaymentsPageKey(queryKey, unitId, excludePage),
    [unitId],
  );
  const pageState = useUnitHistoryPage(payments, {
    enabled,
    page,
    setPage,
    cacheRootKey: PAYMENTS_UNIT_CACHE_ROOT,
    matchesKey,
    keptCountState,
  });

  if (!enabled) {
    return <p className="p-6 text-base text-muted-foreground">{t("common.notAuthorized")}</p>;
  }

  return (
    <UnitPaymentsTable
      rows={pageState.rows}
      page={page}
      setPage={setPage}
      loading={pageState.loading}
      error={!pageState.loading && payments.isError}
      empty={!pageState.loading && !payments.isError && pageState.rows.length === 0}
      onRetry={pageState.retry}
      pagerCount={pageState.pagerCount}
      showBackToFirstPage={pageState.showBackToFirstPage}
      onBackToFirstPage={pageState.returnToFirstPage}
    />
  );
}

/**
 * جدول دفعات الصفحة المحمّلة مع فرز محلي لا يعيد الجلب ولا يلمس حالة الترقيم.
 *
 * The sort state deliberately lives in this child rather than beside the
 * useUnitPayments call above: a header click re-renders only the table, so the
 * paged query keeps its identity and no extra request is recorded.
 */
function UnitPaymentsTable({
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
  rows: Tables<"payments">[];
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
  const { sort, toggle, sorted: sortedPayments } = useTableSort(rows, unitPaymentSortValue);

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
                <SortableHead sortKey="method" sort={sort} toggle={toggle}>
                  {t("payments.method")}
                </SortableHead>
                <SortableHead sortKey="status" sort={sort} toggle={toggle}>
                  {t("common.status")}
                </SortableHead>
                <SortableHead sortKey="amount" sort={sort} toggle={toggle}>
                  {t("payments.amount")}
                </SortableHead>
                <SortableHead sortKey="payment_date" sort={sort} toggle={toggle}>
                  {t("payments.date")}
                </SortableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedPayments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell className="font-mono text-xs">{payment.code}</TableCell>
                  <TableCell>{t(`paymentMethod.${payment.method}`)}</TableCell>
                  <TableCell>
                    <Badge variant={paymentStatusTone(payment.status)}>
                      {t(`paymentStatus.${payment.status}`)}
                    </Badge>
                  </TableCell>
                  <TableCell>{formatAmount(payment.amount ?? 0, locale)}</TableCell>
                  <TableCell>
                    <FormattedDate value={payment.payment_date} />
                  </TableCell>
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
