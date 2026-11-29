import { useEffect, useState } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { CompanyDeletionState } from "@/platform/companyLifecycle";
import {
  cancelPlatformCompanyDeletion,
  deletePlatformCompany,
  fetchPlatformCompanyDeletion,
} from "@/platform/companyLifecycleFns";
import { platformErrorMessage } from "@/platform/platformFns";

/** ما تحتاجه منطقة الحذف النهائي لشركة واحدة. */
export interface CompanyDangerZoneProps {
  companyId: string;
  nameAr: string;
  nameEn: string;
  /** يتغيّر بعد كل تغيير في حالة الشركة، لتعيد المنطقة قراءة ما يمنع الحذف. */
  refreshKey: string;
  /** يُستدعى بعد نجاح الحذف، لتغادر الصفحة شركة لم تعد موجودة. */
  onDeleted: () => void;
  /** يُستدعى بعد حذف فشل أو إلغاء حذف، لتعيد الصفحة قراءة الشركة وعلامة حذفها. */
  onChanged: () => void;
  /** يعطّل الحذف وإعادته وإلغاءه ما دامت الصفحة لا تعرف حالة الشركة الحالية (فشلت آخر قراءة). */
  disabled?: boolean;
}

/** أنواع السجلات التي تمنع الحذف، بترتيب عرضها. */
const BLOCKER_KINDS = [
  "contracts",
  "invoices",
  "concessionInvoices",
  "payments",
  "paymentRequests",
  "expenses",
  "salaries",
  "renterHistory",
] as const;

/**
 * يقص المسافات وحدها من طرفي النص، كما يفعل `btrim` في قاعدة البيانات.
 *
 * `String.prototype.trim` also removes tabs and non-breaking spaces, which
 * the database keeps; using it would enable the button for a name the
 * database then refuses.
 */
function trimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

/**
 * هل يطابق الاسم المكتوب اسم الشركة بالعربية أو الإنجليزية بعد قص المسافات من الطرفين؟
 *
 * Only enables the button; the typed text is sent as typed and the database
 * alone decides.
 */
function confirmNameMatches(typed: string, nameAr: string, nameEn: string): boolean {
  const trimmed = trimSpaces(typed);
  return trimmed !== "" && (trimmed === trimSpaces(nameAr) || trimmed === trimSpaces(nameEn));
}

/**
 * منطقة الحذف النهائي للشركة: متاحة فقط لشركة موقوفة فارغة، وبكتابة اسمها.
 *
 * The button is disabled, with the blocking counts on screen, whenever the
 * server says the company cannot be deleted; the confirm button inside the
 * dialog stays disabled until the name is typed. Both are conveniences: the
 * database checks everything before any file is removed. When a deletion
 * started and did not finish, the zone says so and offers retry and cancel.
 */
export function CompanyDangerZone({
  companyId,
  nameAr,
  nameEn,
  refreshKey,
  onDeleted,
  onChanged,
  disabled = false,
}: CompanyDangerZoneProps) {
  const { t } = useI18n();
  const [deletion, setDeletion] = useState<CompanyDeletionState | null>(null);
  const [reloads, setReloads] = useState(0);
  const [open, setOpen] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchPlatformCompanyDeletion({ companyId })
      .then((state) => {
        if (!cancelled) setDeletion(state);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(platformErrorMessage(t, cause));
      });
    return () => {
      cancelled = true;
    };
  }, [companyId, refreshKey, reloads, t]);

  /** يمسح الاسم المكتوب والخطأ عند إغلاق النافذة. */
  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      setTypedName("");
      setError(null);
    }
  }

  /** يعيد قراءة حالة الحذف هنا وحالة الشركة في الصفحة بعد أن تغيّرت. */
  function refreshAfterChange() {
    setReloads((count) => count + 1);
    onChanged();
  }

  /**
   * يحذف الشركة نهائياً، ويغادر صفحتها عند النجاح.
   *
   * A failure may leave the deletion started (the marker is set before any
   * file is removed), so the state is read again to show retry and cancel.
   */
  async function handleConfirm() {
    setError(null);
    setBusy(true);
    try {
      await deletePlatformCompany({ companyId, confirmName: typedName });
      setOpen(false);
      onDeleted();
    } catch (cause) {
      setError(platformErrorMessage(t, cause));
      refreshAfterChange();
    } finally {
      setBusy(false);
    }
  }

  /** يلغي حذفاً بدأ ولم يكتمل، فتعود الشركة موقوفة عادية. */
  async function handleCancelDeletion() {
    setError(null);
    setBusy(true);
    try {
      await cancelPlatformCompanyDeletion({ companyId });
      refreshAfterChange();
    } catch (cause) {
      setError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  const canDelete = deletion?.canDelete ?? false;
  const inProgress = Boolean(deletion?.deletionStartedAt);
  const nameMatches = confirmNameMatches(typedName, nameAr, nameEn);

  return (
    <section className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4">
      <h2 className="text-lg font-semibold text-destructive">
        {t("platformCompaniesUi.delete.title")}
      </h2>
      <p className="text-sm">{t("platformCompaniesUi.delete.body")}</p>

      {inProgress ? (
        <div
          className="space-y-1 rounded-lg border border-destructive/40 p-3 text-sm"
          data-testid="company-delete-in-progress"
          role="status"
        >
          <p className="font-medium">{t("platformCompaniesUi.delete.inProgressTitle")}</p>
          <p>{t("platformCompaniesUi.delete.inProgressBody")}</p>
        </div>
      ) : null}

      {deletion && !canDelete ? (
        <div className="space-y-2 text-sm" data-testid="company-delete-blockers">
          <p className="text-muted-foreground">{t("platformCompaniesUi.delete.blocked")}</p>
          <ul className="flex flex-wrap gap-4">
            {BLOCKER_KINDS.map((kind) => (
              <li key={kind}>
                {t(`platformCompaniesUi.delete.${kind}`)}:{" "}
                <span className="tabular-nums font-medium">{deletion.blockers[kind]}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {error && !open ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <AlertDialog open={open} onOpenChange={handleOpenChange}>
          <AlertDialogTrigger asChild>
            <Button variant="destructive" disabled={!canDelete || busy || disabled}>
              {inProgress
                ? t("platformCompaniesUi.delete.retry")
                : t("platformCompaniesUi.delete.button")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("platformCompaniesUi.delete.title")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t("platformCompaniesUi.delete.body")}
              </AlertDialogDescription>
            </AlertDialogHeader>

            <div className="grid gap-1.5">
              <Label htmlFor="platform-company-delete-name" required>
                {t("platformCompaniesUi.delete.confirmLabel")}
              </Label>
              <Input
                id="platform-company-delete-name"
                value={typedName}
                autoComplete="off"
                onChange={(event) => setTypedName(event.target.value)}
              />
            </div>

            {error ? (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}

            <AlertDialogFooter>
              <AlertDialogCancel asChild>
                <Button variant="outline">{t("common.cancel")}</Button>
              </AlertDialogCancel>
              <Button
                variant="destructive"
                onClick={() => void handleConfirm()}
                disabled={busy || !nameMatches || disabled}
              >
                {busy
                  ? t("platformCompaniesUi.status.busy")
                  : t("platformCompaniesUi.delete.confirm")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {inProgress ? (
          <Button
            variant="outline"
            disabled={busy || disabled}
            onClick={() => void handleCancelDeletion()}
          >
            {t("platformCompaniesUi.delete.cancelDeletion")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
