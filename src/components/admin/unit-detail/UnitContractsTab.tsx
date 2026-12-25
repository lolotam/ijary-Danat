import { useCallback, useState } from "react";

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
import type { ArchiveMode } from "@/hooks/archiveMode";
import { useContracts, type ContractWithRelations } from "@/hooks/useContracts";
import { useI18n } from "@/i18n/provider";
import { unitContractSortValue } from "@/lib/adminTableSortValues";
import { formatAmount } from "@/lib/money";

/** جذر مفاتيح استعلامات العقود في `removeQueries` عند تصحيح العدد بعد التقليص. */
const CONTRACTS_CACHE_ROOT = ["contracts"] as const;

/**
 * يطابق مفتاح استعلام صفحة عقود هذه الوحدة في نمط الأرشفة نفسه فقط، لأن تصحيح
 * العدد بعد التقليص يخصّ صفحات هذا النطاق وحده؛ حذف مفاتيح بنمط آخر أو لوحدة
 * أخرى — أو مفاتيح التصدير وبطاقة العقد النشط — يُبطل ذاكرة طازجة لا علاقة لها
 * بالتصحيح.
 */
function isUnitContractsPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  archiveMode: ArchiveMode,
): boolean {
  if (queryKey[0] !== CONTRACTS_CACHE_ROOT[0]) return false;
  const keyParams = queryKey[1];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  return (
    filters.unitId === unitId &&
    filters.archiveMode === archiveMode &&
    filters.pageSize === UNIT_HISTORY_PAGE_SIZE &&
    filters.state === undefined &&
    filters.tenantId === undefined &&
    (filters.search === undefined || filters.search === "")
  );
}

/**
 * تبويب عقود الوحدة: ترقيم خادمي من 50 صف مع تبديل الحالية/المؤرشفة وفرز محلي للصفحة.
 *
 * Remounting on scope changes (unit or read permission) resets page, sort and
 * the kept count together; a new unit must never inherit the previous unit's
 * page number or archive slice.
 */
export function UnitContractsTab({ unitId, enabled }: { unitId: string; enabled: boolean }) {
  return (
    <UnitContractsTabContent
      key={`${unitId}:${enabled ? "1" : "0"}`}
      unitId={unitId}
      enabled={enabled}
    />
  );
}

/**
 * محتوى تبويب العقود: يملك نمط الأرشفة وأزرار تبديله ويعرض شريحة صفحة واحدة تحته.
 *
 * Keying the slice on `archiveMode` remounts it on every switch, so page
 * number, page-local sort and the kept count of the previous mode are dropped
 * together — nothing leaks from Current into Archived or back.
 */
function UnitContractsTabContent({ unitId, enabled }: { unitId: string; enabled: boolean }) {
  const { t } = useI18n();
  const [archiveMode, setArchiveMode] = useState<ArchiveMode>("current");

  /**
   * يبدّل نمط الأرشفة؛ مفتاح الشريحة يعيد الترقيم والعدّ والفرز تلقائياً عند إعادة التركيب.
   */
  function switchArchiveMode(next: ArchiveMode) {
    if (next !== archiveMode) setArchiveMode(next);
  }

  return (
    <div className="space-y-3">
      {enabled && (
        <div className="flex gap-2">
          <Button
            variant={archiveMode === "current" ? "secondary" : "outline"}
            size="sm"
            onClick={() => switchArchiveMode("current")}
          >
            {t("archive.view.current")}
          </Button>
          <Button
            variant={archiveMode === "archived" ? "secondary" : "outline"}
            size="sm"
            onClick={() => switchArchiveMode("archived")}
          >
            {t("archive.view.archived")}
          </Button>
        </div>
      )}
      <UnitContractsSlice
        key={archiveMode}
        unitId={unitId}
        archiveMode={archiveMode}
        enabled={enabled}
      />
    </div>
  );
}

/**
 * شريحة صفحة واحدة من عقود الوحدة لنمط أرشفة محدد، وتحتفظ بآخر عدد صفوف ناجح.
 *
 * Still mounted while `enabled` is false so `useContracts` receives
 * `enabled: false` — the disabled query records nothing and the slice renders
 * the not-authorized message instead of the table.
 */
function UnitContractsSlice({
  unitId,
  archiveMode,
  enabled,
}: {
  unitId: string;
  archiveMode: ArchiveMode;
  enabled: boolean;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState(1);
  const contracts = useContracts(
    { unitId, archiveMode, page, pageSize: UNIT_HISTORY_PAGE_SIZE },
    enabled,
  );
  const matchesKey = useCallback(
    (queryKey: readonly unknown[]) => isUnitContractsPageKey(queryKey, unitId, archiveMode),
    [unitId, archiveMode],
  );
  const pageState = useUnitHistoryPage(contracts, {
    enabled,
    page,
    setPage,
    cacheRootKey: CONTRACTS_CACHE_ROOT,
    matchesKey,
  });

  if (!enabled) {
    return <p className="p-6 text-base text-muted-foreground">{t("common.notAuthorized")}</p>;
  }

  return (
    <UnitContractsTable
      rows={pageState.rows}
      page={page}
      setPage={setPage}
      loading={pageState.loading}
      error={!pageState.loading && contracts.isError}
      empty={!pageState.loading && !contracts.isError && pageState.rows.length === 0}
      onRetry={pageState.retry}
      pagerCount={pageState.pagerCount}
      showBackToFirstPage={pageState.showBackToFirstPage}
      onBackToFirstPage={pageState.returnToFirstPage}
    />
  );
}

/**
 * جدول عقود الصفحة المحمّلة مع فرز محلي لا يعيد الجلب ولا يلمس حالة الترقيم.
 *
 * The sort state deliberately lives in this child rather than beside the
 * useContracts call above: a header click re-renders only the table, so the
 * paged query keeps its identity and no extra request is recorded.
 */
function UnitContractsTable({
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
  rows: ContractWithRelations[];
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
  const { sort, toggle, sorted: sortedContracts } = useTableSort(rows, unitContractSortValue);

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
                <SortableHead sortKey="tenant" sort={sort} toggle={toggle}>
                  {t("tenants.title")}
                </SortableHead>
                <SortableHead sortKey="state" sort={sort} toggle={toggle}>
                  {t("common.status")}
                </SortableHead>
                <SortableHead sortKey="start_date" sort={sort} toggle={toggle}>
                  {t("contracts.start")}
                </SortableHead>
                <SortableHead sortKey="end_date" sort={sort} toggle={toggle}>
                  {t("contracts.end")}
                </SortableHead>
                <SortableHead sortKey="monthly_amount" sort={sort} toggle={toggle}>
                  {t("contracts.monthly")}
                </SortableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedContracts.map((contract) => (
                <TableRow key={contract.id}>
                  <TableCell className="font-mono text-xs">{contract.code}</TableCell>
                  <TableCell>{contract.tenant?.name ?? "—"}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{contract.state}</Badge>
                  </TableCell>
                  <TableCell>
                    <FormattedDate value={contract.start_date} />
                  </TableCell>
                  <TableCell>
                    <FormattedDate value={contract.end_date} />
                  </TableCell>
                  <TableCell>{formatAmount(contract.monthly_amount ?? 0, locale)}</TableCell>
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
