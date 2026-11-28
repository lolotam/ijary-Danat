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
 * يبني نموذج التعديل من بيانات الشركة كما حُفظت.
 */
function formFromCompany(company: PlatformCompanyDetail): CompanyForm {
  return {
    nameAr: company.nameAr,
    nameEn: company.nameEn,
    email: company.email ?? "",
    phone: company.phone ?? "",
    whatsapp: company.whatsapp ?? "",
    addressAr: company.addressAr ?? "",
    addressEn: company.addressEn ?? "",
  };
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
 * only way back. While a deletion is in progress neither control shows and
 * saving is disabled: the database refuses them, and a rename, until the
 * deletion is retried or cancelled.
 *
 * Every mutation is bound to the company it started for: the router keeps
 * this component mounted while the id changes, so a late save, status
 * change, lifecycle change or delete for one company must not touch the page
 * of the next. A refresh of the same company keeps a draft the admin is
 * still editing; the draft is rebuilt only for another company, or once it
 * holds nothing unsaved.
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
  // The draft's owner and its unsaved edits: `draftEdits` counts edits and
  // `savedEdits` is the count the stored row already reflects.
  const draftCompanyId = useRef<string | null>(null);
  const draftEdits = useRef(0);
  const savedEdits = useRef(0);

  /** هل ما زالت شركة الرابط هي الشركة التي بدأت لها العملية؟ */
  const isRouteCompany = useCallback((id: string) => sameCompanyId(id, routeCompanyId.current), []);

  /**
   * يقرأ شركة بمعرّفها ويملأ نموذج التعديل بحالتها، ويتجاهل أي رد قديم أو لشركة غير شركة الرابط الحالي.
   *
   * The router can keep this component mounted while the id changes, so a
   * slow answer, or a lifecycle callback started for the previous company,
   * could land after the new one. A load is bound to the id it was called
   * with, and its answer is written only while that id is still the route's
   * and it is the latest request. The draft is replaced only when it belongs
   * to another company or holds no unsaved edit, checked when the answer
   * lands, so edits typed while the request was in flight survive too.
   */
  const load = useCallback(
    async (id: string) => {
      const sequence = ++loadSequence.current;
      const isCurrent = () => sequence === loadSequence.current && isRouteCompany(id);
      setLoading(true);
      try {
        const loaded = await fetchPlatformCompany({ companyId: id });
        if (!isCurrent()) return;
        setCompany(loaded);
        const draftIsOwn =
          draftCompanyId.current !== null && sameCompanyId(draftCompanyId.current, loaded.id);
        if (!draftIsOwn || draftEdits.current === savedEdits.current) {
          draftCompanyId.current = loaded.id;
          savedEdits.current = draftEdits.current;
          setForm(formFromCompany(loaded));
        }
        setError(null);
      } catch (cause) {
        if (isCurrent()) setError(platformErrorMessage(t, cause));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [t, isRouteCompany],
  );

  /**
   * يعيد قراءة الشركة بعد عملية بدأت لها، ويتجاهل الطلب إن تغيّرت شركة الرابط منذ بدايتها.
   */
  const reloadAfterMutation = useCallback(
    (startedFor: string) => {
      if (isRouteCompany(startedFor)) void load(startedFor);
    },
    [isRouteCompany, load],
  );

  useEffect(() => {
    setBusy(false);
    setSaveError(null);
    setSaved(false);
    void load(companyId);
  }, [companyId, load]);

  /** يضع قيمة حقل واحد من نموذج التعديل ويعدّه تعديلاً لم يُحفظ. */
  function setField(field: keyof CompanyForm, value: string) {
    draftEdits.current += 1;
    setForm((current) => (current ? { ...current, [field]: value } : current));
    setSaved(false);
  }

  /**
   * يحفظ بيانات الشركة القابلة للتعديل، ويرفض إن لم تكن الشركة المحمّلة شركة الرابط الحالي.
   *
   * The form holds the loaded company's values; saving them under another
   * route id would write one company's details onto another. The answer is
   * applied only while the route still names the company it was sent for.
   */
  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!form || !company || !isRouteCompany(company.id) || company.deletionStartedAt) return;
    const startedFor = companyId;
    const editsSent = draftEdits.current;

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
      if (!isRouteCompany(startedFor)) return;
      savedEdits.current = editsSent;
      setCompany((current) => (current ? { ...current, ...updated } : current));
      setSaved(true);
    } catch (cause) {
      if (isRouteCompany(startedFor)) setSaveError(platformErrorMessage(t, cause));
    } finally {
      if (isRouteCompany(startedFor)) setBusy(false);
    }
  }

  /** يحدّث حالة الشركة التي تغيّرت حالتها ويعيد قراءتها، ما دامت هي شركة الرابط. */
  function handleStatusChanged(startedFor: string, next: CompanyStatus) {
    if (!isRouteCompany(startedFor)) return;
    reloadAfterMutation(startedFor);
    setCompany((current) =>
      current && sameCompanyId(current.id, startedFor) ? { ...current, status: next } : current,
    );
  }

  /** يغادر صفحة شركة حُذفت إلى قائمة الشركات، ما دامت هي شركة الرابط. */
  function handleDeleted(startedFor: string) {
    if (isRouteCompany(startedFor)) void navigate({ to: "/platform/companies" });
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
          {company.deletionStartedAt ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("platformCompaniesUi.detail.saveLockedDuringDeletion")}
            </p>
          ) : null}

          <div>
            <Button type="submit" disabled={busy || Boolean(company.deletionStartedAt)}>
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
                  onStatusChanged={(next) => handleStatusChanged(companyId, next)}
                />
              )}
              <CompanyArchiveControl
                companyId={companyId}
                archived={company.archivedAt !== null}
                onChanged={() => reloadAfterMutation(companyId)}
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
        onDeleted={() => handleDeleted(companyId)}
        onChanged={() => reloadAfterMutation(companyId)}
      />
    </section>
  );
}
