import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { UseQueryResult } from "@tanstack/react-query";

import { PartialPaymentsPanel } from "@/components/admin/PaymentSidePanels";
import { TableState } from "@/components/admin/Phase2Ui";
import { InvoiceRowsTable } from "@/components/admin/tenant-detail/InvoiceRowsTable";
import { RenterPaymentsPanel } from "@/components/admin/tenant-detail/RenterPaymentsPanel";
import { TenantDocumentsManager } from "@/components/admin/TenantDocumentsManager";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Contract } from "@/hooks/useContracts";
import type { InvoiceWithRelations } from "@/hooks/useInvoices";
import type { Tenant } from "@/hooks/useTenants";
import { useI18n } from "@/i18n/provider";
import { formatAmount } from "@/lib/money";
import { contractStateTone } from "@/lib/statusTone";

interface PagedResult<T> {
  items: T[];
  count: number;
}

/**
 * خصائص تبويبات تفاصيل المستأجر المشتركة بين العرض الشامل وتبويبات العقود.
 *
 * Everything the tenant detail page needs to show a tenant's position, whether
 * combined or split by contract.
 */
export interface TenantDetailTabsProps {
  tenantId: string;
  tenant: Tenant;
  companyId: string | null;
  contracts: Pick<UseQueryResult, "isLoading" | "error">;
  tenantContracts: Contract[];
  invoices: UseQueryResult<PagedResult<InvoiceWithRelations>>;
  canReadPayments?: boolean;
}

/**
 * يعرض الوضع الكامل للمستأجر في مكان واحد: الفواتير والدفعات المقسّمة إلى صفحات والعقود والمستندات.
 *
 * The tenant's combined view — invoices, paged payments, contracts and documents
 * across all of their contracts. The per-contract tabs answer "what happened on
 * this lease", and this one answers "what does this tenant owe us in total",
 * which no single contract tab can. Payments are split into pages of 100 here
 * because the tenant-wide ledger can run far longer than one contract's.
 */
export function TenantWideTabs({
  tenantId,
  tenant,
  companyId,
  contracts,
  tenantContracts,
  invoices,
  canReadPayments = true,
}: TenantDetailTabsProps) {
  const { t, locale } = useI18n();

  return (
    <Tabs defaultValue="invoices">
      <TabsList>
        <TabsTrigger value="invoices">{t("invoices.title")}</TabsTrigger>
        <TabsTrigger value="payments">{t("tenants.allPayments")}</TabsTrigger>
        <TabsTrigger value="partial-payments">{t("partialPayments.title")}</TabsTrigger>
        <TabsTrigger value="contracts">{t("contracts.title")}</TabsTrigger>
        <TabsTrigger value="documents">{t("tenants.documents")}</TabsTrigger>
      </TabsList>
      <TabsContent value="invoices">
        <InvoiceRowsTable
          invoices={invoices.data?.items ?? []}
          loading={invoices.isLoading}
          error={Boolean(invoices.error)}
        />
      </TabsContent>
      <TabsContent value="payments">
        <RenterPaymentsPanel tenantId={tenantId} enabled={canReadPayments} />
      </TabsContent>
      <TabsContent value="partial-payments">
        <PartialPaymentsPanel scope={{ tenantId }} />
      </TabsContent>
      <TabsContent value="contracts">
        <div className="overflow-hidden rounded-xl border bg-card">
          <TableState
            loading={contracts.isLoading}
            error={Boolean(contracts.error)}
            empty={!tenantContracts.length}
          >
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("common.code")}</TableHead>
                  <TableHead>{t("common.state")}</TableHead>
                  <TableHead>{t("contracts.start")}</TableHead>
                  <TableHead>{t("contracts.end")}</TableHead>
                  <TableHead>{t("contracts.rent")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tenantContracts.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-mono text-xs">{c.code}</TableCell>
                    <TableCell>
                      <Badge variant={contractStateTone(c.state)}>
                        {t(`contractState.${c.state}`)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <FormattedDate value={c.start_date} />
                    </TableCell>
                    <TableCell>
                      <FormattedDate value={c.end_date} />
                    </TableCell>
                    <TableCell>{formatAmount(c.monthly_amount ?? 0, locale)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableState>
        </div>
      </TabsContent>
      <TabsContent value="documents" className="space-y-3">
        <div className="flex justify-end">
          <Button asChild variant="outline" size="sm">
            <Link to="/admin/tenants/$id/documents" params={{ id: tenantId }}>
              <ExternalLink className="size-4" />
              {t("tenants.openDocumentsPage")}
            </Link>
          </Button>
        </div>
        <TenantDocumentsManager
          tenantId={tenantId}
          companyId={companyId}
          tenant={tenant}
          enableShare
        />
      </TabsContent>
    </Tabs>
  );
}
