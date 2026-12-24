import { useEffect, useState } from "react";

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
  const [page, setPage] = useState(1);
  const [keptCount, setKeptCount] = useState<number | null>(null);
  /**
   * لحظة استجابة الصفحة التي أثبتت أن الصفحة المفتوحة خارج النطاق؛ لا يُقبل بعدها رد أقدم منها لأن نسخة الذاكرة القديمة تحمل صفوفاً وعدداً لم يبقَ لهما وجود.
   */
  const [requiredAfter, setRequiredAfter] = useState<number | null>(null);
  const payments = usePayments({ tenantId, page, pageSize: PAGE_SIZE }, enabled);
  const { dataUpdatedAt, errorUpdatedAt, fetchStatus, refetch } = payments;

  /**
   * لا يقرر الصفوف والعدد والخطأ إلا رد حديث: وصل بعد لحظة التصحيح، أو وصل بينما هذه الصفحة معروضة.
   * القاعدة الثانية لا تعتمد على ساعة الجهاز التي قد تتراجع، فلا يتحول الانتظار إلى طلبات لا تنتهي.
   * والخطأ رد أيضاً، فتُعرض حالته بدل انتظار بلا نهاية.
   */
  const responseFresh =
    requiredAfter === null ||
    payments.isFetchedAfterMount === true ||
    dataUpdatedAt >= requiredAfter ||
    errorUpdatedAt >= requiredAfter;
  const successCount = enabled && responseFresh && payments.isSuccess ? payments.data.count : null;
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
   * يصحّح الصفحة الخارجة عن النطاق إلى آخر صفحة صالحة، ويسجّل لحظة الاستجابة التي كشفت التقليص قبل نقل الصفحة حتى لا تعرض النسخة المخبّأة القديمة صفوفها.
   */
  useEffect(() => {
    if (pageOutOfRange && lastValidPage !== null) {
      setRequiredAfter(dataUpdatedAt || null);
      setPage(lastValidPage);
    }
  }, [pageOutOfRange, lastValidPage, dataUpdatedAt]);

  /**
   * يطلب قراءة جديدة للصفحة المصحّحة، لأن النسخة المخبّأة التي ما زالت طازجة لا تبدأ طلباً بمفردها.
   * ويطلبه فقط حين لا يكون هناك طلب جارٍ: الطلب الجاري لا يُلغى ويعاد، والقراءة المعلّقة مؤقتاً تستأنف وحدها عند عودة الاتصال.
   */
  useEffect(() => {
    if (requiredAfter !== null && !responseFresh && fetchStatus === "idle") {
      void refetch();
    }
  }, [requiredAfter, responseFresh, fetchStatus, refetch]);

  const pageResponseReady = responseFresh && !pageOutOfRange;
  const rows = pageResponseReady ? (payments.data?.items ?? []) : [];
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
    void refetch();
  }

  if (!enabled) return null;

  const loading = !pageResponseReady || payments.isPending;
  const activeCount = successCount ?? keptCount;
  const pagerCount =
    pageResponseReady &&
    activeCount !== null &&
    activeCount > 0 &&
    page <= Math.max(1, Math.ceil(activeCount / PAGE_SIZE))
      ? activeCount
      : null;
  const showBackToFirstPage =
    pageResponseReady && payments.isError && page > 1 && pagerCount === null;

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border bg-card">
        <TableState
          loading={loading}
          error={pageResponseReady && payments.isError}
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
        <Button variant="outline" size="sm" onClick={() => setPage(1)}>
          {t("common.backToFirstPage")}
        </Button>
      )}
    </div>
  );
}
