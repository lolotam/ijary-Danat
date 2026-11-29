import { useEffect, useState } from "react";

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
import type { EnablePlatformMfaResult } from "@/platform/platformMfaSettingsFns";

export interface PlatformMfaEnableDialogProps {
  open: boolean;
  hasVerifiedFactor: boolean;
  onOpenChange: (open: boolean) => void;
  challengeAndVerify: (code: string) => Promise<void>;
  enableMfa: (input: { mode: "restore" | "new" }) => Promise<EnablePlatformMfaResult>;
  onSuccess: () => void;
  onNavigateToMfa: () => void;
}

/**
 * نافذة تشغيل التحقق بخطوتين لمشرف المنصة: استرجاع الكود المحفوظ أو إنشاء كود جديد.
 */
export function PlatformMfaEnableDialog({
  open,
  hasVerifiedFactor,
  onOpenChange,
  challengeAndVerify,
  enableMfa,
  onSuccess,
  onNavigateToMfa,
}: PlatformMfaEnableDialogProps) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<"restore" | "new">(hasVerifiedFactor ? "restore" : "new");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setChoice(hasVerifiedFactor ? "restore" : "new");
      setCode("");
      setError(null);
    }
  }, [open, hasVerifiedFactor]);

  /**
   * يحسم ما إذا كان الخيار المختار يحتاج رمزاً من تطبيق المصادقة.
   *
   * "New" wipes the owner's factor, so it needs the same fresh proof as
   * "restore" whenever a factor is still there. Without one there is nothing
   * to prove — that is the admin who came back through a recovery code.
   */
  const needsCode = choice === "restore" || (choice === "new" && hasVerifiedFactor);

  /** ينفّذ الاسترجاع أو الكود الجديد بعد التحقق من الرمز. */
  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    setSubmitting(true);
    try {
      if (needsCode) {
        const parsed = parseTotpCode(code);
        if (!parsed) {
          setError(t("platform.settings.mfa.error.invalidCode"));
          return;
        }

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

      const result = await enableMfa({ mode: choice });
      if (!result.ok) {
        if (result.reason === "reverify_required") {
          setError(t("platform.settings.mfa.error.reverifyRequired"));
        } else if (result.reason === "no_kept_factor") {
          setError(t("platform.settings.mfa.error.noKeptFactor"));
        } else {
          setError(t("platform.settings.mfa.error.generic"));
        }
        return;
      }

      onSuccess();
      onOpenChange(false);
      if (choice === "new") {
        onNavigateToMfa();
      }
    } catch {
      setError(t("platform.settings.mfa.error.generic"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("platform.settings.mfa.enableTitle")}</DialogTitle>
          <DialogDescription>{t("platform.settings.mfa.enableHint")}</DialogDescription>
        </DialogHeader>

        <form className="grid gap-4" onSubmit={handleSubmit}>
          <div
            className="grid gap-2"
            role="radiogroup"
            aria-label={t("platform.settings.mfa.enableTitle")}
          >
            {hasVerifiedFactor && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
                <input
                  type="radio"
                  name="enable-mfa-mode"
                  value="restore"
                  checked={choice === "restore"}
                  onChange={() => setChoice("restore")}
                  className="mt-0.5"
                />
                <span>{t("platform.settings.mfa.restoreFactor")}</span>
              </label>
            )}

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
              <input
                type="radio"
                name="enable-mfa-mode"
                value="new"
                checked={choice === "new"}
                onChange={() => setChoice("new")}
                className="mt-0.5"
              />
              <span>{t("platform.settings.mfa.newFactor")}</span>
            </label>
          </div>

          {needsCode && (
            <div className="grid gap-1.5">
              <Label htmlFor="platform-mfa-enable-code">
                {t("platform.settings.mfa.codeLabel")}
              </Label>
              <Input
                id="platform-mfa-enable-code"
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
              onClick={() => onOpenChange(false)}
            >
              {t("platform.settings.mfa.cancel")}
            </Button>
            <Button type="submit" disabled={submitting}>
              {t("platform.settings.mfa.confirmEnable")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
