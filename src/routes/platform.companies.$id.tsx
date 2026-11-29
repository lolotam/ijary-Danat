import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { CompanyArchiveControl } from "@/components/platform/CompanyArchiveControl";
import { CompanyDangerZone } from "@/components/platform/CompanyDangerZone";
import {
  type CompanyForm,
  type CompanyFormField,
  formFromCompany,
  mergeLoadedCompany,
  patchFromEditedFields,
  storedFields,
  withStoredFields,
} from "@/components/platform/companyEditDraft";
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
import { COMPANY_UPDATE_CONFLICT } from "@/platform/companyUpdateConflict";
import {
  fetchPlatformCompany,
  platformErrorMessage,
  updatePlatformCompany,
} from "@/platform/platformFns";

export const Route = createFileRoute("/platform/companies/$id")({
  ssr: false,
  component: PlatformCompanyDetailPage,
});

/**
 * هل يشير المعرّفان إلى الشركة نفسها؟ المعرّف UUID، فلا يفرق حالة الأحرف.
 */
function sameCompanyId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** صف شركة على الشاشة ثبت أنه قد يكون قديماً: فشلت إعادة قراءته، أو رُفض حفظه لأن الصف تغيّر. */
type StaleRow = {
  id: string;
  updatedAt: string;
  /** رسالة فشل إعادة القراءة مع زر إعادة المحاولة؛ `null` بعد رفض حفظ، فإعادة القراءة تبدأ وحدها. */
  refreshError: string | null;
};

/**
 * هل الصف المعروض هو نفسه الصف الذي ثبت أنه قد يكون قديماً؟
 *
 * The mark names the row (id and version), so leaving the company and coming
 * back while its reload is pending keeps it; only a load that succeeds, and
 * replaces or refreshes the row, clears it.
 */
function isStaleRow(stale: StaleRow | null, company: PlatformCompanyDetail | null): boolean {
  return (
    stale !== null &&
    company !== null &&
    sameCompanyId(stale.id, company.id) &&
    stale.updatedAt === company.updatedAt
  );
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
 * of the next. Edits are tracked per field: a refresh of the same company
 * keeps every field the admin edited and shows the stored value of the
 * others, and a save sends only the edited fields, so it cannot write back a
 * value another admin changed meanwhile.
 */
export function PlatformCompanyDetailPage() {
  const { t } = useI18n();
  const { id: companyId } = Route.useParams();
  const navigate = useNavigate();
  const [company, setCompany] = useState<PlatformCompanyDetail | null>(null);
  const [form, setForm] = useState<CompanyForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A failed refresh or a refused save of the company whose form is on
  // screen: the form and the admin's edits stay, and every action waits for
  // a reload that succeeds.
  const [stale, setStale] = useState<StaleRow | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [nothingToSave, setNothingToSave] = useState(false);
  const [busy, setBusy] = useState(false);
  // `loadSequence` numbers every load started; `settledLoad` is the number of
  // the latest one whose answer the page has taken in.
  const loadSequence = useRef(0);
  const settledLoad = useRef(0);
  const routeCompanyId = useRef(companyId);
  routeCompanyId.current = companyId;
  // The draft's owner, and each unsaved field with the number of its last
  // edit, so a save clears only the fields it sent and nobody edited since.
  const draftCompanyId = useRef<string | null>(null);
  // Bumped whenever the draft is rebuilt for another company, so a save
  // started for an earlier draft (A, then B, then A again) cannot touch it.
  const draftGeneration = useRef(0);
  const editedFields = useRef(new Map<CompanyFormField, number>());
  const editCount = useRef(0);
  // Numbers every save started; only the latest may report on the page.
  const saveSequence = useRef(0);
  // The row on screen, read by a load that fails after the render it started in.
  const companyRef = useRef(company);
  companyRef.current = company;
  const staleCompany = isStaleRow(stale, company);

  /** هل ما زالت شركة الرابط هي الشركة التي بدأت لها العملية؟ */
  const isRouteCompany = useCallback((id: string) => sameCompanyId(id, routeCompanyId.current), []);

  /**
   * يقرأ شركة بمعرّفها ويملأ نموذج التعديل بحالتها، ويتجاهل أي رد قديم أو لشركة غير شركة الرابط الحالي.
   *
   * The router can keep this component mounted while the id changes, so a
   * slow answer, or a lifecycle callback started for the previous company,
   * could land after the new one. A load is bound to the id it was called
   * with, and its answer is written only while that id is still the route's
   * and it is the latest request. For the same company the edited fields are
   * kept, read when the answer lands, so edits typed while the request was
   * in flight survive too; another company gets a fresh draft. A failed
   * refresh of the company the form already holds keeps the form and its
   * edits and shows a retryable message; only a company never loaded here
   * gets the full-page error.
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
        if (!draftIsOwn) {
          draftCompanyId.current = loaded.id;
          draftGeneration.current += 1;
          editedFields.current.clear();
        }
        const edited = new Set(editedFields.current.keys());
        setForm((current) =>
          current && draftIsOwn
            ? mergeLoadedCompany(current, loaded, edited)
            : formFromCompany(loaded),
        );
        setError(null);
        setStale(null);
      } catch (cause) {
        if (!isCurrent()) return;
        const message = platformErrorMessage(t, cause);
        const retained = companyRef.current;
        const formIsOwn =
          draftCompanyId.current !== null &&
          sameCompanyId(draftCompanyId.current, id) &&
          retained !== null &&
          sameCompanyId(retained.id, id);
        if (formIsOwn) {
          setError(null);
          setStale({ id: retained.id, updatedAt: retained.updatedAt, refreshError: message });
        } else {
          setError(message);
        }
      } finally {
        if (isCurrent()) {
          settledLoad.current = sequence;
          setLoading(false);
        }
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

  // The effect reads the latest `load` through a ref so that it runs only when
  // the company changes: `load` changes with the locale (`t`), and rerunning
  // the effect then would end a pending save's busy state.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    setBusy(false);
    setSaveError(null);
    setSaved(false);
    setNothingToSave(false);
    void loadRef.current(companyId);
  }, [companyId]);

  /** يضع قيمة حقل واحد من نموذج التعديل ويعدّه تعديلاً لم يُحفظ. */
  function setField(field: CompanyFormField, value: string) {
    editCount.current += 1;
    editedFields.current.set(field, editCount.current);
    setForm((current) => (current ? { ...current, [field]: value } : current));
    setSaved(false);
    setNothingToSave(false);
  }

  /**
   * يحفظ بيانات الشركة القابلة للتعديل، ويرفض إن لم تكن الشركة المحمّلة شركة الرابط الحالي.
   *
   * The form holds the loaded company's values; saving them under another
   * route id would write one company's details onto another. The answer is
   * applied only while the route still names the company it was sent for.
   * Only edited fields are sent, and the answer is applied to those fields
   * only. If a load was in flight when the save started, or started since,
   * the page may already hold newer values than the saved row, so the
   * company is read again instead; that read supersedes every load started
   * before the save completed, so none of them can bring back an older value.
   * The answer is dropped, and the company read again, when the draft was
   * rebuilt since the save started (the route left the company and came back).
   * The save carries the loaded row's `updatedAt`; the server refuses it with
   * `COMPANY_UPDATE_CONFLICT` once another write moved the row; the version
   * it was built on is then marked stale at once, even after the route moved
   * away, so returning to it before a read succeeds keeps its actions locked,
   * and the page reads the company again if it is still the route's. A late
   * refusal never replaces the mark of a newer row on screen. A save
   * with no edited field sends nothing, and no save starts on a stale row.
   * The saved notice waits until no field edited meanwhile is left unsaved.
   * Only the latest save on the current draft may set the error, the saved
   * notice or busy: an older save finishing late, after A, B, A and a new
   * save, must not end the new save's busy state or show its own error.
   */
  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!form || !company || !isRouteCompany(company.id) || company.deletionStartedAt) return;
    if (staleCompany) return;
    const startedFor = companyId;
    const sent = new Map(editedFields.current);
    const loadAtStart = loadSequence.current;
    const pageWasSettled = settledLoad.current === loadAtStart;
    const generationAtStart = draftGeneration.current;
    const saveAtStart = ++saveSequence.current;
    /** هل هذا الحفظ ما زال آخر حفظ على مسودة شركة الرابط نفسها؟ */
    const isLatestSave = () =>
      isRouteCompany(startedFor) &&
      saveSequence.current === saveAtStart &&
      draftGeneration.current === generationAtStart;

    setSaveError(null);
    if (sent.size === 0) {
      setSaved(false);
      setNothingToSave(true);
      return;
    }
    setNothingToSave(false);
    if (!form.nameAr.trim() || !form.nameEn.trim()) {
      setSaveError(t("platformCompaniesUi.detail.error.nameRequired"));
      return;
    }

    setBusy(true);
    try {
      const updated = await updatePlatformCompany({
        companyId,
        ...patchFromEditedFields(form, new Set(sent.keys())),
        expectedUpdatedAt: company.updatedAt,
      });
      if (!isRouteCompany(startedFor)) return;
      if (draftGeneration.current !== generationAtStart) {
        void load(startedFor);
        return;
      }
      for (const [field, edit] of sent) {
        if (editedFields.current.get(field) === edit) editedFields.current.delete(field);
      }
      if (pageWasSettled && loadSequence.current === loadAtStart) {
        const savedFields = new Set(sent.keys());
        const settledFields = [...savedFields].filter((field) => !editedFields.current.has(field));
        setCompany((current) =>
          current
            ? { ...current, ...storedFields(updated, savedFields), updatedAt: updated.updatedAt }
            : current,
        );
        setForm((draft) => (draft ? withStoredFields(draft, updated, settledFields) : draft));
      } else {
        void load(startedFor);
      }
      // An edit typed while the save was in flight is still unsaved.
      if (isLatestSave() && editedFields.current.size === 0) setSaved(true);
    } catch (cause) {
      // The version this save was built on is stale until a read of what is
      // stored now succeeds, even if the route left the company meanwhile. A
      // mark already on a newer row on screen is kept, and so is one already
      // on this very version: it may carry a failed refresh's error, which
      // still explains the lock until a reload succeeds.
      if (cause instanceof Error && cause.message === COMPANY_UPDATE_CONFLICT) {
        const rejected = { id: company.id, updatedAt: company.updatedAt, refreshError: null };
        const shown = companyRef.current;
        setStale((current) => {
          if (isStaleRow(current, shown) && !isStaleRow(rejected, shown)) return current;
          const sameVersion =
            current !== null &&
            sameCompanyId(current.id, rejected.id) &&
            current.updatedAt === rejected.updatedAt;
          return sameVersion ? current : rejected;
        });
        if (isRouteCompany(startedFor)) void load(startedFor);
      }
      if (isLatestSave()) setSaveError(platformErrorMessage(t, cause));
    } finally {
      if (isLatestSave()) setBusy(false);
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
  const refreshError = staleCompany ? stale?.refreshError : null;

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

          {/* Shown for any stale row, not only after a failed refresh: a first
              save conflict marks the row stale with no error, and its reload
              may never settle. */}
          {staleCompany ? (
            <div
              className="flex flex-wrap items-center gap-3 text-sm text-destructive"
              role={refreshError ? "alert" : undefined}
              data-testid="company-refresh-error"
            >
              {refreshError ? <p>{refreshError}</p> : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                // Stays enabled while a reload runs: a stalled automatic one
                // would otherwise leave no way out, and `load` drops the
                // answer of any request a newer one superseded.
                onClick={() => void load(companyId)}
              >
                {t("platformCompaniesUi.detail.refreshRetry")}
              </Button>
            </div>
          ) : null}
          {saveError ? (
            <p className="text-sm text-destructive" role="alert">
              {saveError}
            </p>
          ) : null}
          {nothingToSave ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("platformCompaniesUi.detail.nothingToSave")}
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
            <Button
              type="submit"
              disabled={busy || staleCompany || Boolean(company.deletionStartedAt)}
            >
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
                  disabled={staleCompany}
                />
              )}
              <CompanyArchiveControl
                companyId={companyId}
                archived={company.archivedAt !== null}
                onChanged={() => reloadAfterMutation(companyId)}
                disabled={staleCompany}
              />
            </div>
          )}
        </aside>
      </div>

      <SubscriptionPanel companyId={companyId} />
      <LimitsPanel companyId={companyId} />
      <ModuleSwitches companyId={companyId} />
      <DomainsPanel companyId={companyId} />
      <CompanyUsersPanel key={companyId} companyId={companyId} />
      <SupportSessionPanel companyId={companyId} />
      <CompanyDangerZone
        companyId={companyId}
        nameAr={company.nameAr}
        nameEn={company.nameEn}
        refreshKey={`${company.status}:${company.archivedAt ?? ""}:${company.deletionStartedAt ?? ""}`}
        onDeleted={() => handleDeleted(companyId)}
        onChanged={() => reloadAfterMutation(companyId)}
        disabled={staleCompany}
      />
    </section>
  );
}
