import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { UnitContractsTab } from "@/components/admin/unit-detail/UnitContractsTab";
import { UnitInvoicesTab } from "@/components/admin/unit-detail/UnitInvoicesTab";
import { UnitPaymentsTab } from "@/components/admin/unit-detail/UnitPaymentsTab";
import {
  CONTRACTS_CACHE_ROOT,
  INVOICES_CACHE_ROOT,
  PAYMENTS_UNIT_CACHE_ROOT,
  isUnitContractsRevocationKey,
  isUnitInvoicesPageKey,
  isUnitPaymentsPageKey,
} from "@/components/admin/unit-detail/unitHistoryQueryKeys";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ArchiveMode } from "@/hooks/archiveMode";
import { useI18n } from "@/i18n/provider";

/** التبويبات الثلاثة لسجل الوحدة؛ قيمتها في `Tabs` ومفاتيح `TabsContent`. */
type UnitHistoryTab = "contracts" | "invoices" | "payments";

/**
 * يخلي صفحات نطاق واحد من سجل الوحدة المخبّأة في الذاكرة فور سحب إذن قراءته —
 * بما فيها صفحات التبويب الخامل الذي لا يملك شريحة مركّبة — دون لمس مفاتيح
 * النطاقات الأخرى. يقتصر على مفاتيح الوحدة الحالية ومطابقاتها المعتمدة، فلا
 * يمس وحدة أخرى ولا قائمة بحث أو تصدير أو بطاقة العقد النشط.
 */
function useEvictOnReadDenial(
  allowed: boolean,
  unitId: string,
  cacheRoot: readonly string[],
  matchesUnitKey: (queryKey: readonly unknown[], unitId: string) => boolean,
) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (allowed) return;
    queryClient.removeQueries({
      queryKey: cacheRoot,
      predicate: (cached) => matchesUnitKey(cached.queryKey, unitId),
    });
  }, [allowed, unitId, queryClient, cacheRoot, matchesUnitKey]);
}

/**
 * تبويبات سجل الوحدة الثلاثة مع حفظ حالة الصفحة ونمط الأرشفة وآخر عدد ناجح
 * لكل تبويب عبر تبديل التبويبات، دون تركيب التبويبات الخاملة أو إطلاق
 * استعلاماتها.
 *
 * Per-tab state (page, archive mode, kept count) lives here, ABOVE the Radix
 * tabs, because switching tabs unmounts the inactive `TabsContent` and would
 * otherwise drop its page and re-query page 1 on return. The whole component is
 * keyed on the unit id by the route, so a unit switch remounts it and resets
 * every tab, page, archive mode and kept count together. Permission flips clear
 * the tab's kept count AND evict that tab's cached pages for this unit (including
 * inactive tabs, whose slices are unmounted) so a denied list never shows stale
 * rows or a stale total, while the page number and archive mode are kept so the
 * employee returns to the same place once reading is restored.
 */
export function UnitHistoryTabs({
  unitId,
  canReadContracts,
  canReadInvoices,
  canReadPayments,
}: {
  unitId: string;
  canReadContracts: boolean;
  canReadInvoices: boolean;
  canReadPayments: boolean;
}) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<UnitHistoryTab>("contracts");
  const [contractsArchiveMode, setContractsArchiveMode] = useState<ArchiveMode>("current");
  const [contractsPage, setContractsPage] = useState(1);
  const [invoicesPage, setInvoicesPage] = useState(1);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [contractsKeptCount, setContractsKeptCount] = useState<number | null>(null);
  const [invoicesKeptCount, setInvoicesKeptCount] = useState<number | null>(null);
  const [paymentsKeptCount, setPaymentsKeptCount] = useState<number | null>(null);

  /**
   * يسقط آخر عدد ناجح لأي تبويب أُسحب منه إذن القراءة كي لا يظهر عدّ قديم
   * لتبويب ممنوع، ولا يعود عند استعادة الإذن.
   */
  useEffect(() => {
    if (!canReadContracts) setContractsKeptCount(null);
  }, [canReadContracts]);
  useEffect(() => {
    if (!canReadInvoices) setInvoicesKeptCount(null);
  }, [canReadInvoices]);
  useEffect(() => {
    if (!canReadPayments) setPaymentsKeptCount(null);
  }, [canReadPayments]);

  useEvictOnReadDenial(
    canReadContracts,
    unitId,
    CONTRACTS_CACHE_ROOT,
    isUnitContractsRevocationKey,
  );
  useEvictOnReadDenial(canReadInvoices, unitId, INVOICES_CACHE_ROOT, isUnitInvoicesPageKey);
  useEvictOnReadDenial(canReadPayments, unitId, PAYMENTS_UNIT_CACHE_ROOT, isUnitPaymentsPageKey);

  /**
   * يبدّل نمط أرشفة العقود فقط عند تغيّره، ويعيد صفحته إلى الأولى ويسقط عدّه
   * كي لا يرث نمط الأرشفة الجديد صفحة أو ترقيماً من النمط السابق.
   */
  function changeContractsArchiveMode(mode: ArchiveMode) {
    if (mode === contractsArchiveMode) return;
    setContractsArchiveMode(mode);
    setContractsPage(1);
    setContractsKeptCount(null);
  }

  /**
   * يحدّث التبويب النشط فقط حين تكون القيمة أحد مفاتيح التبويبات الثلاثة.
   */
  function changeTab(next: string) {
    if (next === "contracts" || next === "invoices" || next === "payments") setActiveTab(next);
  }

  return (
    <Tabs value={activeTab} onValueChange={changeTab}>
      <TabsList>
        <TabsTrigger value="contracts">{t("contracts.title")}</TabsTrigger>
        <TabsTrigger value="invoices">{t("invoices.title")}</TabsTrigger>
        <TabsTrigger value="payments">{t("payments.title")}</TabsTrigger>
      </TabsList>

      <TabsContent value="contracts">
        <UnitContractsTab
          unitId={unitId}
          enabled={canReadContracts}
          archiveMode={contractsArchiveMode}
          onArchiveModeChange={changeContractsArchiveMode}
          page={contractsPage}
          onPageChange={setContractsPage}
          keptCountState={[contractsKeptCount, setContractsKeptCount]}
        />
      </TabsContent>

      <TabsContent value="invoices">
        <UnitInvoicesTab
          unitId={unitId}
          enabled={canReadInvoices}
          page={invoicesPage}
          onPageChange={setInvoicesPage}
          keptCountState={[invoicesKeptCount, setInvoicesKeptCount]}
        />
      </TabsContent>

      <TabsContent value="payments">
        <UnitPaymentsTab
          unitId={unitId}
          enabled={canReadPayments}
          page={paymentsPage}
          onPageChange={setPaymentsPage}
          keptCountState={[paymentsKeptCount, setPaymentsKeptCount]}
        />
      </TabsContent>
    </Tabs>
  );
}
