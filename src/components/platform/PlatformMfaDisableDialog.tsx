import { useState } from "react";

import { isInvalidTotpCodeError, parseTotpCode } from "@/auth/mfa";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { DisablePlatformMfaResult } from "@/platform/platformMfaSettingsFns";

export interface PlatformMfaDisableDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** هل يوجد عامل TOTP مؤكَّد؟ بدونه لا رمز يمكن التحقق منه. */
  hasVerifiedFactor: boolean;
  challengeAndVerify: (code: string) => Promise<void>;
  disableMfa: (input: { keepFactor: boolean }) => Promise<DisablePlatformMfaResult>;
  onSuccess: () => void;
}

/**
 * نافذة إيقاف التحقق بخطوتين لمشرف المنصة: تختار الإبقاء على الكود أو حذفه وتتحقق برمز حالي.
 */
export function PlatformMfaDisableDialog({
  open,
  onOpenChange,
  hasVerifiedFactor,
  challengeAndVerify,
  disableMfa,
  onSuccess,
}: PlatformMfaDisableDialogProps) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<"keep" | "delete">("keep");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** يعيد ضبط حقول النافذة عند إغلاقها أو فتحها. */
  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setChoice("keep");
      setCode("");
      setError(null);
    }
    onOpenChange(nextOpen);
  }

  /** يتحقق من الرمز الحالي ثم يطلب إيقاف التحقق بخطوتين من الخادم. */
  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    // A verified factor is the owner's property, so the session has to prove it
    // still holds the app. With no factor there is nothing to prove.
    const parsed = hasVerifiedFactor ? parseTotpCode(code) : null;
    if (hasVerifiedFactor && !parsed) {
      setError(t("platform.settings.mfa.error.invalidCode"));
      return;
    }

    setSubmitting(true);
    try {
      if (parsed) {
        try {
          await challengeAndVerify(parsed);
        } catch (challengeError) {
          setError(
            isInvalidTotpCodeError(challengeError)
              ? t("platform.settings.mfa.error.wrongCode")
              : t("platform.settings.mfa.error.generic"),
          );
          return;
        }
      }

      const result = await disableMfa({ keepFactor: choice === "keep" });
      if (!result.ok) {
        setError(
          result.reason === "reverify_required"
            ? t("platform.settings.mfa.error.reverifyRequired")
            : t("platform.settings.mfa.error.generic"),
        );
        return;
      }

      onSuccess();
      handleOpenChange(false);
    } catch {
      setError(t("platform.settings.mfa.error.generic"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("platform.settings.mfa.disableTitle")}</DialogTitle>
          <DialogDescription>{t("platform.settings.mfa.disableHint")}</DialogDescription>
        </DialogHeader>

        <form className="grid gap-4" onSubmit={handleSubmit}>
          <div
            className="grid gap-2"
            role="radiogroup"
            aria-label={t("platform.settings.mfa.disableTitle")}
          >
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
              <input
                type="radio"
                name="disable-mfa-mode"
                value="keep"
                checked={choice === "keep"}
                onChange={() => setChoice("keep")}
                className="mt-0.5"
              />
              <span>{t("platform.settings.mfa.keepFactor")}</span>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
              <input
                type="radio"
                name="disable-mfa-mode"
                value="delete"
                checked={choice === "delete"}
                onChange={() => setChoice("delete")}
                className="mt-0.5"
              />
              <span>{t("platform.settings.mfa.deleteFactor")}</span>
            </label>
          </div>

          {hasVerifiedFactor && (
            <div className="grid gap-1.5">
              <Label htmlFor="platform-mfa-disable-code">
                {t("platform.settings.mfa.codeLabel")}
              </Label>
              <Input
                id="platform-mfa-disable-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                dir="ltr"
                placeholder="123456"
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
          )}

          {error && (
            <p
              className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              role="alert"
            >
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => handleOpenChange(false)}
            >
              {t("platform.settings.mfa.cancel")}
            </Button>
            <Button type="submit" variant="destructive" disabled={submitting}>
              {t("platform.settings.mfa.confirmDisable")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
