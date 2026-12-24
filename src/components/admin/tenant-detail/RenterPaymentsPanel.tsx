import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { TableState, Pager } from "@/components/admin/Phase2Ui";
import { SortableHead, useTableSort } from "@/components/admin/SortableTable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormattedDate } from "@/components/ui/formatted-date";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePayments } from "@/hooks/usePayments";
import { useI18n } from "@/i18n/provider";
import { tenantWidePaymentSortValue } from "@/lib/adminTableSortValues";
import { formatAmount } from "@/lib/money";
import { paymentStatusTone } from "@/lib/statusTone";

const PAGE_SIZE = 100;

/**
 * يطابق مفتاح استعلام صفحة مدفوعات هذا المستأجر غير المفلترة فقط، لأن تصحيح العدد
 * بعد التقليص يخصّ صفحات «كل المدفوعات» لهذا المستأجر وحده؛ حذف مفاتيح بمسوّحات أخرى
 * أو لمستأجر آخر يُبطل ذاكرة طازجة لا علاقة لها بالتصحيح.
 *
 * The key layout mirrors `usePayments`, and the helper lives here rather than in
 * that hook because panel tests mock `@/hooks/usePayments` and never load it.
 * If `/admin/payments` filters solely by the same `tenantId` with
 * `pageSize: 100`, it shares this exact `["payments", ...]` query key and its
 * cache entry is refreshed together on count shrink — the same underlying
 * dataset, never a cross-Renter or cross-filter collision.
 */
function isRenterPaymentsPageKey(queryKey: readonly unknown[], tenantId: string): boolean {
  if (queryKey[0] !== "payments") return false;
  const keyParams = queryKey[1];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  return (
    filters.tenantId === tenantId &&
    filters.pageSize === PAGE_SIZE &&
    filters.amountMax === undefined &&
    filters.amountMin === undefined &&
    filters.dateFrom === undefined &&
    filters.dateTo === undefined &&
    filters.method === undefined &&
    filters.status === undefined &&
    (filters.search === undefined || filters.search === "")
  );
}

/**
 * يعرض مدفوعات المستأجر كاملة بترقيم من 100 صف مع إعادة المحاولة والاحتفاظ بآخر عدد ناجح.
 *
 * One panel serves both the wide view and the payments-only tab beside the
 * contract tabs, so paging and its failure rules exist once.
 */
export function RenterPaymentsPanel({ tenantId, enabled }: { tenantId: string; enabled: boolean }) {
  // Remounting on scope changes resets page, sort and the kept count together;
  // a new Renter must never inherit the previous Renter's page number.
  return (
    <RenterPaymentsPanelContent
      key={`${tenantId}:${enabled ? "enabled" : "disabled"}`}
      tenantId={tenantId}
      enabled={enabled}
    />
  );
}

/**
 * محتوى لوحة المدفوعات المعزول بمفتاح المستأجر والصلاحية، ويحتفظ بآخر عدد صفوف ناجح.
 *
 * The kept count survives a failed page only while that page still exists in
 * the last successful count; that is what prevents a failed page 2 rendering
 * as "2 / 1".
 */
function RenterPaymentsPanelContent({ tenantId, enabled }: { tenantId: string; enabled: boolean }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [keptCount, setKeptCount] = useState<number | null>(null);
  const payments = usePayments({ tenantId, page, pageSize: PAGE_SIZE }, enabled);

  const successCount = enabled && payments.isSuccess ? payments.data.count : null;
  const lastValidPage =
    successCount === null ? null : Math.max(1, Math.ceil(successCount / PAGE_SIZE));
  const pageOutOfRange = lastValidPage !== null && page > lastValidPage;

  /**
   * يحتفظ بآخر عدد ناجح ليبقى ترقيم الصفحة الفاشلة متسقاً مع الصفحات التي كانت موجودة فعلاً.
   */
  useEffect(() => {
    if (successCount !== null && successCount !== keptCount) setKeptCount(successCount);
  }, [successCount, keptCount]);

  /**
   * يحذف صفحات مدفوعات المستأجر المخبّأة قبل نقل الصفحة إلى آخر صفحة صالحة،
   * حتى يُعاد طلب الصفحة المصحّحة دون اعتماد على ساعة الجهاز وحتى عند إغلاق التبويب وإعادة فتحه قبل وصول الرد.
   */
  useEffect(() => {
    if (pageOutOfRange && lastValidPage !== null) {
      queryClient.removeQueries({
        queryKey: ["payments"],
        predicate: (query) => isRenterPaymentsPageKey(query.queryKey, tenantId),
      });
      setPage(lastValidPage);
    }
  }, [pageOutOfRange, lastValidPage, queryClient, tenantId]);

  const loading = pageOutOfRange || Boolean(payments.isPending || payments.isLoading);
  const rows = !loading && !payments.isError ? (payments.data?.items ?? []) : [];
  const { sort, toggle, sorted: sortedPayments } = useTableSort(rows, tenantWidePaymentSortValue);
  // Display position, not server order: a page-local sort must keep page N
  // numbered from (N - 1) * 100 + 1 upwards.
  const numberedRows = sortedPayments.map((payment, index) => ({
    payment,
    rowNumber: (page - 1) * PAGE_SIZE + index + 1,
  }));

  /**
   * يعيد تحميل صفحة المدفوعات الحالية بعد فشل قراءتها دون تعديل أي بيانات مالية.
   */
  function retryPayments() {
    void payments.refetch();
  }

  /**
   * يعيد العرض إلى الصفحة الأولى من مدفوعات المستأجر بعد فشل تحميل صفحة لاحقة.
   */
  function returnToFirstPage() {
    setPage(1);
  }

  if (!enabled) return null;

  const activeCount = successCount ?? keptCount;
  const pagerCount =
    !loading &&
    activeCount !== null &&
    activeCount > 0 &&
    page <= Math.max(1, Math.ceil(activeCount / PAGE_SIZE))
      ? activeCount
      : null;
  const showBackToFirstPage = !loading && payments.isError && page > 1;

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border bg-card">
        <TableState
          loading={loading}
          error={!loading && payments.isError}
          empty={!loading && !payments.isError && numberedRows.length === 0}
          onRetry={retryPayments}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 text-muted-foreground">
                  {t("common.rowNumber")}
                </TableHead>
                <SortableHead sortKey="code" sort={sort} toggle={toggle}>
                  {t("common.code")}
                </SortableHead>
                <SortableHead sortKey="date" sort={sort} toggle={toggle}>
                  {t("payments.date")}
                </SortableHead>
                <SortableHead sortKey="method" sort={sort} toggle={toggle}>
                  {t("payments.method")}
                </SortableHead>
                <SortableHead sortKey="amount" sort={sort} toggle={toggle}>
                  {t("payments.amount")}
                </SortableHead>
                <SortableHead sortKey="state" sort={sort} toggle={toggle}>
                  {t("common.state")}
                </SortableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {numberedRows.map(({ payment, rowNumber }) => (
                <TableRow key={payment.id}>
                  <TableCell className="w-10 text-muted-foreground">{rowNumber}</TableCell>
                  <TableCell className="font-mono text-xs">{payment.code}</TableCell>
                  <TableCell>
                    <FormattedDate value={payment.payment_date} />
                  </TableCell>
                  <TableCell>{t(`paymentMethod.${payment.method}`)}</TableCell>
                  <TableCell>{formatAmount(payment.amount ?? 0, locale)}</TableCell>
                  <TableCell>
                    <Badge variant={paymentStatusTone(payment.status)}>
                      {t(`paymentStatus.${payment.status}`)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableState>
      </div>
      {pagerCount !== null && (
        <Pager page={page} pageSize={PAGE_SIZE} count={pagerCount} setPage={setPage} />
      )}
      {showBackToFirstPage && (
        <Button variant="outline" size="sm" onClick={returnToFirstPage}>
          {t("common.backToFirstPage")}
        </Button>
      )}
    </div>
  );
}
