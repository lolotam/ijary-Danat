import { useState } from "react";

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
  const payments = usePayments({ tenantId, page, pageSize: PAGE_SIZE }, enabled);

  const successCount = enabled && payments.isSuccess ? payments.data.count : null;
  const lastValidPage =
    successCount === null ? null : Math.max(1, Math.ceil(successCount / PAGE_SIZE));

  if (successCount !== null && successCount !== keptCount) setKeptCount(successCount);
  const pageOutOfRange = lastValidPage !== null && page > lastValidPage;
  if (pageOutOfRange && lastValidPage !== null) setPage(lastValidPage);

  const rows = payments.data?.items ?? [];
  const numberedRows = rows.map((payment, index) => ({
    payment,
    rowNumber: (page - 1) * PAGE_SIZE + index + 1,
  }));
  const {
    sort,
    toggle,
    sorted: sortedRows,
  } = useTableSort(numberedRows, (row, key) => tenantWidePaymentSortValue(row.payment, key));

  if (!enabled) return null;
  if (pageOutOfRange) return null;

  const activeCount = successCount ?? keptCount;
  const pagerCount =
    activeCount !== null &&
    activeCount > 0 &&
    page <= Math.max(1, Math.ceil(activeCount / PAGE_SIZE))
      ? activeCount
      : null;
  const showBackToFirstPage = payments.isError && page > 1 && pagerCount === null;

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border bg-card">
        <TableState
          loading={payments.isLoading}
          error={payments.isError}
          empty={!payments.isLoading && !payments.isError && sortedRows.length === 0}
          onRetry={() => {
            void payments.refetch();
          }}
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
              {sortedRows.map(({ payment, rowNumber }) => (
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
