import { useEffect, useState } from "react";

import { UnitContractsTab } from "@/components/admin/unit-detail/UnitContractsTab";
import { UnitInvoicesTab } from "@/components/admin/unit-detail/UnitInvoicesTab";
import { UnitPaymentsTab } from "@/components/admin/unit-detail/UnitPaymentsTab";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ArchiveMode } from "@/hooks/archiveMode";
import { useI18n } from "@/i18n/provider";

/** التبويبات الثلاثة لسجل الوحدة؛ قيمتها في `Tabs` ومفاتيح `TabsContent`. */
type UnitHistoryTab = "contracts" | "invoices" | "payments";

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
 * the tab's kept count so a denied list never keeps a stale total.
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
