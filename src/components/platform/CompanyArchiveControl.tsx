import { useState } from "react";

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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n/provider";
import { archivePlatformCompany, restorePlatformCompany } from "@/platform/companyLifecycleFns";
import { platformErrorMessage } from "@/platform/platformFns";

/** ما يعرضه زر أرشفة الشركة أو استعادتها. */
export interface CompanyArchiveControlProps {
  companyId: string;
  archived: boolean;
  /** يُستدعى بعد نجاح الأرشفة أو الاستعادة، لتعيد الصفحة قراءة الشركة. */
  onChanged: () => void;
  /** يعطّل الزر ونافذته ما دامت الصفحة لا تعرف حالة الشركة الحالية (فشلت آخر قراءة). */
  disabled?: boolean;
}

/** أقصى طول لسبب الأرشفة، كما تقبله العملية. */
const MAX_REASON_LENGTH = 500;

/**
 * زر أرشفة الشركة بسبب إلزامي، أو استعادتها إن كانت مؤرشفة.
 *
 * Archive is a suspension, so it asks for a reason the way suspending does;
 * the confirm button stays disabled until one is typed, so the server's
 * refusal is never the first time the super admin learns it is required.
 * Restore needs no reason: it undoes a decision that is already on record.
 */
export function CompanyArchiveControl({
  companyId,
  archived,
  onChanged,
  disabled = false,
}: CompanyArchiveControlProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** يمسح ما كُتب في النافذة قبل إغلاقها. */
  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      setReason("");
      setError(null);
    }
  }

  /** ينفّذ الأرشفة أو الاستعادة، ويبلغ الصفحة عند نجاحها. */
  async function handleConfirm() {
    setError(null);
    setBusy(true);
    try {
      if (archived) {
        await restorePlatformCompany({ companyId });
      } else {
        await archivePlatformCompany({ companyId, reason: reason.trim() });
      }
      handleOpenChange(false);
      onChanged();
    } catch (cause) {
      setError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  const prefix = archived ? "platformCompaniesUi.restore" : "platformCompaniesUi.archive";
  const canConfirm = !busy && (archived || reason.trim().length > 0);

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          {t(`${prefix}.button`)}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(`${prefix}.title`)}</AlertDialogTitle>
          <AlertDialogDescription>{t(`${prefix}.body`)}</AlertDialogDescription>
        </AlertDialogHeader>

        {archived ? null : (
          <div className="grid gap-1.5">
            <Label htmlFor="platform-company-archive-reason" required>
              {t("platformCompaniesUi.archive.reason")}
            </Label>
            <Textarea
              id="platform-company-archive-reason"
              value={reason}
              maxLength={MAX_REASON_LENGTH}
              onChange={(event) => setReason(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("platformCompaniesUi.archive.reasonHint")}
            </p>
          </div>
        )}

        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="outline">{t("common.cancel")}</Button>
          </AlertDialogCancel>
          <Button onClick={() => void handleConfirm()} disabled={!canConfirm || disabled}>
            {busy ? t("platformCompaniesUi.status.busy") : t(`${prefix}.confirm`)}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
