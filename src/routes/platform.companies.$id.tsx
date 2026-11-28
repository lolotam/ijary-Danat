import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { CompanyArchiveControl } from "@/components/platform/CompanyArchiveControl";
import { CompanyDangerZone } from "@/components/platform/CompanyDangerZone";
import { CompanyStatusControl } from "@/components/platform/CompanyStatusControl";
import { CompanyUsersPanel } from "@/components/platform/CompanyUsersPanel";
import { DomainsPanel } from "@/components/platform/DomainsPanel";
import { LimitsPanel } from "@/components/platform/LimitsPanel";
import { ModuleSwitches } from "@/components/platform/ModuleSwitches";
import { SubscriptionPanel } from "@/components/platform/SubscriptionPanel";
import { SupportSessionPanel } from "@/components/platform/SupportSessionPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { CompanyStatus } from "@/integrations/supabase/database.types";
import type { PlatformCompanyDetail } from "@/platform/companies";
import {
  fetchPlatformCompany,
  platformErrorMessage,
  updatePlatformCompany,
} from "@/platform/platformFns";

/** حقول نموذج تعديل الشركة. */
interface CompanyForm {
  nameAr: string;
  nameEn: string;
  email: string;
  phone: string;
  whatsapp: string;
  addressAr: string;
  addressEn: string;
}

export const Route = createFileRoute("/platform/companies/$id")({
  ssr: false,
  component: PlatformCompanyDetailPage,
});

/**
 * يحوّل حقلاً فارغاً إلى `null`، لأن الحقل الفارغ يمسح القيمة لا يتركها.
 */
function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * هل يشير المعرّفان إلى الشركة نفسها؟ المعرّف UUID، فلا يفرق حالة الأحرف.
 */
function sameCompanyId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * صفحة شركة واحدة: بياناتها القابلة للتعديل، وحالتها وأرشفتها، وحساباتها،
 * ومنطقة حذفها النهائي.
 *
 * The short name is shown but not edited: the database freezes it after the
 * insert, because the company's address is built on it. An archived company
 * hides the suspend/activate control: reactivating it without clearing the
 * archive would break the archived-means-suspended rule, so restore is the
 * only way back. While a deletion is in progress neither control shows: the
 * database refuses both until the deletion is retried or cancelled.
 */
export function PlatformCompanyDetailPage() {
  const { t } = useI18n();
  const { id: companyId } = Route.useParams();
  const navigate = useNavigate();
  const [company, setCompany] = useState<PlatformCompanyDetail | null>(null);
  const [form, setForm] = useState<CompanyForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const loadSequence = useRef(0);
  const routeCompanyId = useRef(companyId);
  routeCompanyId.current = companyId;

  /**
   * يقرأ شركة بمعرّفها ويملأ نموذج التعديل بحالتها، ويتجاهل أي رد قديم أو لشركة غير شركة الرابط الحالي.
   *
   * The router can keep this component mounted while the id changes, so a
   * slow answer, or a lifecycle callback started for the previous company,
   * could land after the new one. A load is bound to the id it was called
   * with, and its answer is written only while that id is still the route's
   * and it is the latest request.
   */
  const load = useCallback(
    async (id: string) => {
      const sequence = ++loadSequence.current;
      const isCurrent = () =>
        sequence === loadSequence.current && sameCompanyId(id, routeCompanyId.current);
      setLoading(true);
      try {
        const loaded = await fetchPlatformCompany({ companyId: id });
        if (!isCurrent()) return;
        setCompany(loaded);
        setForm({
          nameAr: loaded.nameAr,
          nameEn: loaded.nameEn,
          email: loaded.email ?? "",
          phone: loaded.phone ?? "",
          whatsapp: loaded.whatsapp ?? "",
          addressAr: loaded.addressAr ?? "",
          addressEn: loaded.addressEn ?? "",
        });
        setError(null);
      } catch (cause) {
        if (isCurrent()) setError(platformErrorMessage(t, cause));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [t],
  );

  /** يعيد قراءة شركة الرابط الحالي، أياً كانت الشركة التي بدأ لها الطلب الذي استدعاه. */
  const reloadRouteCompany = useCallback(() => {
    void load(routeCompanyId.current);
  }, [load]);

  useEffect(() => {
    void load(companyId);
  }, [companyId, load]);

  /** يضع قيمة حقل واحد من نموذج التعديل. */
  function setField(field: keyof CompanyForm, value: string) {
    setForm((current) => (current ? { ...current, [field]: value } : current));
    setSaved(false);
  }

  /**
   * يحفظ بيانات الشركة القابلة للتعديل، ويرفض إن لم تكن الشركة المحمّلة شركة الرابط الحالي.
   *
   * The form holds the loaded company's values; saving them under another
   * route id would write one company's details onto another.
   */
  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!form || !company || !sameCompanyId(company.id, routeCompanyId.current)) return;

    setSaveError(null);
    if (!form.nameAr.trim() || !form.nameEn.trim()) {
      setSaveError(t("platformCompaniesUi.detail.error.nameRequired"));
      return;
    }

    setBusy(true);
    try {
      const updated = await updatePlatformCompany({
        companyId,
        nameAr: form.nameAr,
        nameEn: form.nameEn,
        email: emptyToNull(form.email),
        phone: emptyToNull(form.phone),
        whatsapp: emptyToNull(form.whatsapp),
        addressAr: emptyToNull(form.addressAr),
        addressEn: emptyToNull(form.addressEn),
      });
      setCompany((current) => (current ? { ...current, ...updated } : current));
      setSaved(true);
    } catch (cause) {
      setSaveError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  /** يحدّث حالة الشركة بعد قرار الإيقاف أو إعادة التفعيل، ثم يعيد قراءة شركة الرابط الحالي. */
  function handleStatusChanged(next: CompanyStatus) {
    reloadRouteCompany();
    setCompany((current) =>
      current && sameCompanyId(current.id, routeCompanyId.current)
        ? { ...current, status: next }
        : current,
    );
  }

  /** يغادر صفحة شركة حُذفت إلى قائمة الشركات. */
  function handleDeleted() {
    void navigate({ to: "/platform/companies" });
  }

  // Everything below acts on the route id but reads the loaded row, so the
  // page renders only while both name the same company. A reload of the same
  // company keeps the page on screen, so an open panel keeps its message.
  const loadedIsRouteCompany = company !== null && sameCompanyId(company.id, companyId);

  if (loading && !loadedIsRouteCompany) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {t("common.loading")}
      </p>
    );
  }

  if (error || !company || !form || !loadedIsRouteCompany) {
    return (
      <p className="text-sm text-destructive" role="alert">
        {error ?? t("platformCompaniesUi.error.load")}
      </p>
    );
  }

  return (
    <section className="mx-auto max-w-5xl space-y-6">
      <header className="space-y-2">
        <Link
          to="/platform/companies"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowRight aria-hidden className="size-4 rotate-180" />
          {t("platformCompaniesUi.title")}
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold">{company.nameAr}</h1>
          <Badge variant={company.status === "active" ? "success" : "warning"}>
            {company.status === "active"
              ? t("platformCompaniesUi.status.active")
              : t("platformCompaniesUi.status.suspended")}
          </Badge>
          {company.archivedAt ? (
            <Badge variant="secondary">{t("platformCompaniesUi.status.archived")}</Badge>
          ) : null}
        </div>
        <p dir="ltr" className="font-mono text-sm text-muted-foreground">
          {company.slug}
        </p>
        <p className="text-xs text-muted-foreground">
          {t("platformCompaniesUi.detail.slugReadOnly")}
        </p>
      </header>

      {company.status === "suspended" && company.suspendedReason ? (
        <div className="rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm">
          <p className="font-medium">{t("platformCompaniesUi.detail.suspendedReason")}</p>
          <p className="mt-1">{company.suspendedReason}</p>
          {company.suspendedAt ? (
            <p dir="ltr" className="mt-1 text-xs text-muted-foreground">
              {t("platformCompaniesUi.detail.suspendedAt")}: {company.suspendedAt}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <form className="grid gap-4" onSubmit={handleSave}>
          <h2 className="text-lg font-semibold">{t("platformCompaniesUi.detail.title")}</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-name-ar" required>
                {t("platformCompaniesUi.create.nameAr")}
              </Label>
              <Input
                id="platform-company-name-ar"
                value={form.nameAr}
                onChange={(event) => setField("nameAr", event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-name-en" required>
                {t("platformCompaniesUi.create.nameEn")}
              </Label>
              <Input
                id="platform-company-name-en"
                dir="ltr"
                value={form.nameEn}
                onChange={(event) => setField("nameEn", event.target.value)}
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-email">
                {t("platformCompaniesUi.create.adminEmail")}
              </Label>
              <Input
                id="platform-company-email"
                type="email"
                value={form.email}
                onChange={(event) => setField("email", event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-phone">
                {t("platformCompaniesUi.create.adminPhone")}
              </Label>
              <Input
                id="platform-company-phone"
                type="tel"
                value={form.phone}
                onChange={(event) => setField("phone", event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-whatsapp">
                {t("platformCompaniesUi.edit.whatsapp")}
              </Label>
              <Input
                id="platform-company-whatsapp"
                type="tel"
                value={form.whatsapp}
                onChange={(event) => setField("whatsapp", event.target.value)}
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-address-ar">{t("common.addressAr")}</Label>
              <Input
                id="platform-company-address-ar"
                value={form.addressAr}
                onChange={(event) => setField("addressAr", event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-address-en">{t("common.addressEn")}</Label>
              <Input
                id="platform-company-address-en"
                dir="ltr"
                value={form.addressEn}
                onChange={(event) => setField("addressEn", event.target.value)}
              />
            </div>
          </div>

          {saveError ? (
            <p className="text-sm text-destructive" role="alert">
              {saveError}
            </p>
          ) : null}
          {saved ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("common.saved")}
            </p>
          ) : null}

          <div>
            <Button type="submit" disabled={busy}>
              {t("common.save")}
            </Button>
          </div>
        </form>

        <aside className="space-y-3 rounded-xl border border-border bg-card p-4">
          <h2 className="text-lg font-semibold">{t("platformCompaniesUi.detail.title")}</h2>
          {company.deletionStartedAt ? (
            <p className="text-sm text-destructive" role="status">
              {t("platformCompaniesUi.delete.inProgressTitle")}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {company.archivedAt ? null : (
                <CompanyStatusControl
                  companyId={companyId}
                  status={company.status}
                  onStatusChanged={handleStatusChanged}
                />
              )}
              <CompanyArchiveControl
                companyId={companyId}
                archived={company.archivedAt !== null}
                onChanged={reloadRouteCompany}
              />
            </div>
          )}
        </aside>
      </div>

      <SubscriptionPanel companyId={companyId} />
      <LimitsPanel companyId={companyId} />
      <ModuleSwitches companyId={companyId} />
      <DomainsPanel companyId={companyId} />
      <CompanyUsersPanel companyId={companyId} />
      <SupportSessionPanel companyId={companyId} />
      <CompanyDangerZone
        companyId={companyId}
        nameAr={company.nameAr}
        nameEn={company.nameEn}
        refreshKey={`${company.status}:${company.archivedAt ?? ""}:${company.deletionStartedAt ?? ""}`}
        onDeleted={handleDeleted}
        onChanged={reloadRouteCompany}
      />
    </section>
  );
}
