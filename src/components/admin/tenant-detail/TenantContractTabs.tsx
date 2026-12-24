import { useEffect, useMemo, useState } from "react";

import { ContractTabPanel } from "@/components/admin/tenant-detail/ContractTabPanel";
import { RenterPaymentsPanel } from "@/components/admin/tenant-detail/RenterPaymentsPanel";
import {
  TenantWideTabs,
  type TenantDetailTabsProps,
} from "@/components/admin/tenant-detail/TenantWideTabs";
import { badgeVariants } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n/provider";
import { contractStateTone } from "@/lib/statusTone";
import { orderContractsOldestFirst } from "@/lib/tenantLocations";
import { cn } from "@/lib/utils";

/** قيمة تبويب مخصّصة لـ«كل المدفوعات» لا يمكن أن تساوي معرّف عقد. */
const ALL_PAYMENTS_TAB = "__all_payments__";

type TabsState = {
  tenantId: string;
  value: string | null;
  parentSelected: string | null;
};

/**
 * يحسب التبويب النشط بعد تغيّر المستأجر أو العقود أو اختيار الأب، دون إغلاق تبويب «كل المدفوعات»
 * عند إعادة التصيير أو عند اختفاء العقد المختار سابقاً بينما التبويب مفتوح.
 *
 * The parent clamps its selected contract to contract IDs, so the payments
 * tab needs its own value here. A later parent change to a different visible
 * contract is still followed, while an unchanged value leaves it open. When
 * the previously selected contract disappears while All payments is open, the
 * parent's fallback for the logo keeps All payments open as long as at least
 * one contract remains visible.
 */
function resolveTabState(
  state: TabsState,
  tenantId: string,
  contractIds: string[],
  parentSelected: string | null,
): TabsState {
  const firstId = contractIds[0] ?? null;
  let value = state.value;
  if (state.tenantId !== tenantId) {
    value = firstId;
  } else {
    const previousParentDisappeared =
      state.parentSelected !== null && !contractIds.includes(state.parentSelected);
    const parentChanged = parentSelected !== state.parentSelected;
    const keepPaymentsTabOpen =
      value === ALL_PAYMENTS_TAB && (previousParentDisappeared || state.parentSelected === null);
    if (
      parentChanged &&
      parentSelected !== null &&
      contractIds.includes(parentSelected) &&
      !keepPaymentsTabOpen
    ) {
      value = parentSelected;
    } else if (value !== ALL_PAYMENTS_TAB && (value === null || !contractIds.includes(value))) {
      // Keeping the payments tab open also keeps the parent's last contract
      // selected for its logo.
      value = firstId;
    }
  }
  if (!contractIds.length) value = null;
  return { tenantId, value, parentSelected };
}

/**
 * تبويبات عقود المستأجر مع تبويب «كل المدفوعات»، ويُبلَّغ الأب بالعقد المختار فقط.
 *
 * Uncontrolled `defaultValue` cannot tell the page-level StoreLogoCard which
 * tab is open. The parent owns the contract id so switching a contract tab
 * swaps the logo; opening All payments leaves that id on the last contract.
 * Every contract still gets a tab whatever its state — an expired lease keeps
 * the invoices it raised. Ordered oldest first so the leading tab is the
 * tenant's first contract.
 */
export function TenantContractTabs({
  selectedContractId,
  onSelectedContractIdChange,
  ...props
}: TenantDetailTabsProps & {
  selectedContractId?: string | null;
  onSelectedContractIdChange?: (contractId: string) => void;
}) {
  const { t } = useI18n();
  const { tenantId, tenant, companyId, contracts, tenantContracts, canReadPayments = true } = props;
  const orderedContracts = useMemo(
    () => orderContractsOldestFirst(tenantContracts),
    [tenantContracts],
  );
  const orderedIds = useMemo(
    () => orderedContracts.map((contract) => contract.id),
    [orderedContracts],
  );
  const [tabState, setTabState] = useState<TabsState>(() => ({
    tenantId,
    value: orderedIds[0] ?? null,
    parentSelected: selectedContractId ?? null,
  }));
  const nextTabState = resolveTabState(tabState, tenantId, orderedIds, selectedContractId ?? null);
  if (
    nextTabState.tenantId !== tabState.tenantId ||
    nextTabState.value !== tabState.value ||
    nextTabState.parentSelected !== tabState.parentSelected
  ) {
    setTabState(nextTabState);
  }
  const activeTab = nextTabState.value;
  const activeContractId = activeTab !== null && activeTab !== ALL_PAYMENTS_TAB ? activeTab : null;

  /**
   * يبلّغ الأب بالعقد المختار، أو بأول عقد متاح عندما يختفي عقده المختار بينما «كل المدفوعات» مفتوحة،
   * حتى ينتقل شعاره إلى العقد الباقي دون إغلاق التبويب.
   */
  useEffect(() => {
    if (activeContractId && activeContractId !== selectedContractId) {
      onSelectedContractIdChange?.(activeContractId);
    } else if (
      activeContractId === null &&
      selectedContractId &&
      !orderedIds.includes(selectedContractId) &&
      orderedIds[0]
    ) {
      onSelectedContractIdChange?.(orderedIds[0]);
    }
  }, [activeContractId, orderedIds, onSelectedContractIdChange, selectedContractId]);

  // `defaultValue` is read once, on mount. The contracts arrive from a query, so
  // mounting before they land would fix the default at `undefined` and leave the
  // strip with nothing selected even after they arrive.
  if (contracts.isLoading)
    return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;

  // Nothing to split by contract, so show the tenant-wide view on its own. The
  // combined tables are only redundant next to per-contract tabs; without them
  // they are the only way to reach this tenant's documents and invoices.
  if (!orderedContracts.length) return <TenantWideTabs {...props} />;

  const tabValue = activeTab ?? orderedContracts[0].id;
  /** يتذكّر التبويب المختار؛ إبلاغ الأب بالعقد يجري في التأثير أعلاه. */
  const handleTabChange = (nextValue: string) => {
    setTabState((current) => ({ ...current, value: nextValue }));
  };

  return (
    <Tabs value={tabValue} onValueChange={handleTabChange}>
      {/* `justify-center` rather than the default start alignment: the strip
          otherwise hugs the writing direction, which puts it on the right in
          Arabic and the left in English for no reason either audience asked
          for. Centring reads the same in both. */}
      <TabsList className="h-auto w-full flex-wrap justify-center gap-2">
        {orderedContracts.map((contract) => (
          <TabsTrigger
            key={contract.id}
            value={contract.id}
            className={cn(
              badgeVariants({ variant: contractStateTone(contract.state) }),
              "h-10 min-w-28 rounded-md px-5 font-mono text-base",
              // Beats the state tone above for the selected tab only. `cn` is
              // tailwind-merge, so these later bg-/text- classes win the
              // conflict rather than depending on stylesheet order — which is
              // what makes composing with badgeVariants safe at all.
              "data-[state=active]:bg-sky-200 data-[state=active]:text-black",
              "data-[state=active]:shadow-sm",
            )}
          >
            {contract.code}
          </TabsTrigger>
        ))}
        <TabsTrigger
          value={ALL_PAYMENTS_TAB}
          className={cn(
            "h-10 min-w-28 rounded-md px-5 text-base",
            "data-[state=active]:bg-sky-200 data-[state=active]:text-black",
            "data-[state=active]:shadow-sm",
          )}
        >
          {t("tenants.allPayments")}
        </TabsTrigger>
      </TabsList>

      {orderedContracts.map((contract) => (
        <TabsContent key={contract.id} value={contract.id}>
          <ContractTabPanel
            contract={contract}
            tenant={tenant}
            companyId={companyId}
            canReadPayments={canReadPayments}
          />
        </TabsContent>
      ))}
      <TabsContent value={ALL_PAYMENTS_TAB}>
        <RenterPaymentsPanel tenantId={tenantId} enabled={canReadPayments} />
      </TabsContent>
    </Tabs>
  );
}
