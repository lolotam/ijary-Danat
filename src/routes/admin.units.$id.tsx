import { Link, createFileRoute } from "@tanstack/react-router";
import { guardModuleRoute } from "@/company/requireModule";
import { ArrowLeft, Printer } from "lucide-react";

import { UnitContractsTab } from "@/components/admin/unit-detail/UnitContractsTab";
import { UnitInvoicesTab } from "@/components/admin/unit-detail/UnitInvoicesTab";
import { UnitPaymentsTab } from "@/components/admin/unit-detail/UnitPaymentsTab";
import { StoreLogoCard } from "@/components/admin/StoreLogoCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormattedDate } from "@/components/ui/formatted-date";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useContracts } from "@/hooks/useContracts";
import { usePermissions } from "@/hooks/usePermissions";
import { useCatalogueLabel } from "@/hooks/useOptionLists";
import { useProperty } from "@/hooks/useProperties";
import { useUnit } from "@/hooks/useUnits";
import { useBrandForUnit } from "@/hooks/useLinkedBrand";
import { useI18n } from "@/i18n/provider";
import { formatKwd } from "@/lib/money";
import { PERMISSIONS } from "@/lib/permissions";
import { auditPrint } from "@/lib/exportAudit";

export const Route = createFileRoute("/admin/units/$id")({
  beforeLoad: () => guardModuleRoute("units"),
  component: UnitDetailPage,
});

/**
 * صفحة تفاصيل الوحدة: بطاقة الوحدة والعقد النشط وثلاثة تبويبات مرقّمة خادمياً.
 *
 * تُحسم صلاحيات القراءة قبل أي استعلام بيانات حتى لا يسرِب ذاكرة React Query
 * المخبأة صفوفاً قبل وضوح قرار الوصول؛ ويُجلب العقد النشط باستعلام واحد مستقل
 * بالترتيب الحتمي الخادمي (`page: 1, pageSize: 1`)، فلا تفرغ بطاقة العقد أو
 * شعار المتجر عند تنقّل صفحات التبويبات أو تبديل عرض الأرشيف (FR-C3).
 */
function UnitDetailPage() {
  const { id } = Route.useParams();
  const { t, locale } = useI18n();
  const permissions = usePermissions();
  // A failed or still-loading lookup decides nothing: every gate below stays
  // closed until the roles and permissions have settled without an error, so a
  // cached list can never leak past an unresolved access check.
  const permissionsReady = !permissions.isPending && !permissions.error;
  const canReadUnit = permissionsReady && permissions.can(PERMISSIONS.UNITS_READ);
  const canReadContracts = permissionsReady && permissions.can(PERMISSIONS.CONTRACTS_READ);
  const canReadInvoices = permissionsReady && permissions.can(PERMISSIONS.INVOICES_READ);
  const canReadPayments = permissionsReady && permissions.can(PERMISSIONS.PAYMENTS_READ);
  const unit = useUnit(id, canReadUnit);
  const property = useProperty(canReadUnit ? (unit.data?.property_id ?? null) : null);
  const unitTypeLabel = useCatalogueLabel("unit_types", "unitType");
  // The active contract is resolved independently of the lists below, so paging
  // to another page or switching to Archived never blanks the card or the
  // storefront line. One query in the server's deterministic order — the FIRST
  // current active contract (`page: 1, pageSize: 1`) — answers it per FR-C3;
  // several active rows are a data anomaly the `one_active_contract_per_unit`
  // constraint already forbids, so no second "last row" lookup is issued.
  // It sits behind the page's own UNITS_READ gate too: a caller who cannot
  // open this page has no card to resolve, so nothing may be requested.
  const activeEnabled = canReadUnit && canReadContracts;
  const linkedBrand = useBrandForUnit(activeEnabled ? id : null);
  const activeContractQuery = useContracts(
    { unitId: id, archiveMode: "current", state: "active", page: 1, pageSize: 1 },
    activeEnabled,
  );
  const active =
    activeEnabled && activeContractQuery.isSuccess
      ? (activeContractQuery.data.items[0] ?? null)
      : null;

  if (permissions.error) {
    return (
      <div className="space-y-3 p-6">
        <p className="text-base text-destructive">{t("common.error")}</p>
        <Button variant="outline" size="sm" onClick={() => void permissions.retry()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (permissions.isPending) return <p>{t("common.loading")}</p>;
  if (!permissions.can(PERMISSIONS.UNITS_READ)) {
    return <p className="text-destructive">{t("common.notAuthorized")}</p>;
  }
  if (unit.isError) {
    return (
      <div className="space-y-3 p-6">
        <p className="text-base text-destructive">{t("common.error")}</p>
        <Button variant="outline" size="sm" onClick={() => void unit.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (unit.isLoading || unit.isPending) return <p>{t("common.loading")}</p>;
  if (!unit.data) return <p>{t("common.notFound")}</p>;

  const u = unit.data;
  const propertyName = property.data
    ? locale === "ar"
      ? property.data.name_ar
      : (property.data.name_en ?? property.data.name_ar)
    : "";

  return (
    <div className="space-y-6 print:space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <Button asChild variant="ghost" size="sm">
            <Link to="/admin/units">
              <ArrowLeft className="size-4" />
              {t("common.back")}
            </Link>
          </Button>
          <h1 className="mt-1 text-2xl font-semibold">{u.name}</h1>
          <p className="text-sm text-muted-foreground font-mono">{u.code}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            auditPrint("unit", id);
            window.print();
          }}
        >
          <Printer className="size-4" />
          {t("common.print")}
        </Button>
      </div>

      {/* Storefront linked to this unit's contract, with its current tenant. */}
      <StoreLogoCard
        brand={activeEnabled ? linkedBrand.data : null}
        tenantName={active?.tenant?.name ?? null}
      />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle>{u.name}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">{unitTypeLabel(u.type)}</Badge>
              <Badge variant={u.status === "vacant" ? "default" : "secondary"}>{u.status}</Badge>
              {u.area ? <Badge variant="outline">{u.area} m²</Badge> : null}
              <Badge variant="outline">
                {t("units.meterOwnership")}: {u.electricity_meter_ownership}
              </Badge>
            </div>
            {u.paci_no ? (
              <p>
                <span className="text-muted-foreground">{t("units.paciNo")}: </span>
                <span className="font-mono text-xs">{u.paci_no}</span>
              </p>
            ) : null}
            <p>
              <span className="text-muted-foreground">{t("properties.title")}: </span>
              {property.data ? (
                <Link
                  to="/admin/properties/$id"
                  params={{ id: property.data.id }}
                  className="text-primary underline"
                >
                  {propertyName}
                </Link>
              ) : (
                "—"
              )}
            </p>
            <p>
              <span className="text-muted-foreground">{t("units.rent")}: </span>
              {u.default_rent ? formatKwd(u.default_rent, locale) : "—"}
            </p>
            {u.description_ar || u.description_en ? (
              <p className="text-muted-foreground">
                {locale === "ar" ? u.description_ar : (u.description_en ?? u.description_ar)}
              </p>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("contracts.active")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {!canReadContracts ? (
              <p className="text-muted-foreground">{t("common.notAuthorized")}</p>
            ) : activeContractQuery.isError ? (
              <div className="space-y-2">
                <p className="text-destructive">{t("common.error")}</p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void activeContractQuery.refetch()}
                >
                  {t("common.retry")}
                </Button>
              </div>
            ) : activeContractQuery.isPending || activeContractQuery.isLoading ? (
              <p className="text-muted-foreground">{t("common.loading")}</p>
            ) : active ? (
              <>
                <p className="font-mono text-xs">{active.code}</p>
                <p>
                  <span className="text-muted-foreground">{t("tenants.title")}: </span>
                  {active.tenant ? (
                    <Link
                      to="/admin/tenants/$id"
                      params={{ id: active.tenant.id }}
                      className="text-primary underline"
                    >
                      {active.tenant.name}
                    </Link>
                  ) : (
                    "—"
                  )}
                </p>
                <p>
                  <span className="text-muted-foreground">{t("contracts.period")}: </span>
                  <FormattedDate value={active.start_date} empty="" /> →{" "}
                  <FormattedDate value={active.end_date} />
                </p>
                <p>
                  <span className="text-muted-foreground">{t("contracts.monthly")}: </span>
                  {formatKwd(active.monthly_amount ?? 0, locale)}
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">{t("units.noActiveContract")}</p>
            )}
          </CardContent>
        </Card>
      </div>

      <Tabs key={id} defaultValue="contracts">
        <TabsList>
          <TabsTrigger value="contracts">{t("contracts.title")}</TabsTrigger>
          <TabsTrigger value="invoices">{t("invoices.title")}</TabsTrigger>
          <TabsTrigger value="payments">{t("payments.title")}</TabsTrigger>
        </TabsList>

        <TabsContent value="contracts">
          <UnitContractsTab unitId={id} enabled={canReadContracts} />
        </TabsContent>

        <TabsContent value="invoices">
          <UnitInvoicesTab unitId={id} enabled={canReadInvoices} />
        </TabsContent>

        <TabsContent value="payments">
          <UnitPaymentsTab unitId={id} enabled={canReadPayments} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
