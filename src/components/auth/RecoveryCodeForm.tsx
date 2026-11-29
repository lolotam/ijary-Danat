import { useState } from "react";

import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";

/** نتيجة محاولة استبدال رمز الاستعادة، كما يعيدها الخادم. */
export type RedeemRecoveryCode = (
  code: string,
) => Promise<{ ok: true } | { ok: false; reason: "invalid" | "rate_limited" }>;

export interface RecoveryCodeFormProps {
  /** معرّف الحقل؛ يختلف عن حقل رمز التطبيق ليتمكّن المستخدم من العودة إليه. */
  inputId: string;
  /** يستبدل الرمز عند الخادم دون أن يثق بمعرّف المستخدم من المتصفح. */
  onRedeem: RedeemRecoveryCode;
  /**
   * يُستدعى فور نجاح استهلاك الرمز عند الخادم، قبل انتظار زر المتابعة.
   */
  onRedeemed?: () => void;
  /**
   * يُستدعى بعد إزالة العامل وتحديث الجلسة، حين يؤكد المستخدم أنه قرأ الإعلان.
   */
  onVerified: () => void;
}

/**
 * ما تعلنه الشاشة بعد استهلاك رمز الاستعادة.
 *
 * The two notices lead to different next steps: a failed session refresh
 * asks for a reload, while a successful one hands the user over to the
 * caller.
 */
type Notice = "refreshFailed" | "removed";

/**
 * يوحّد رمز الاستعادة: يحذف المسافات والشرطات ويحوّل الحروف إلى كبيرة.
 *
 * Codes are printed as `XXXX-XXXX`, but people paste them from messages where
 * the dash or spacing differs; the server hashes the same normalised form.
 */
function normalizeRecoveryCode(raw: string): string {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}

/**
 * نموذج رمز الاستعادة حين يفقد المستخدم هاتفه أو تطبيق المصادقة.
 *
 * On success the factors are already gone server-side. Refreshing here is
 * required before notifying the caller: the session still advertises `aal2`
 * until GoTrue issues a new token, so a panel would otherwise send the user
 * straight back to a challenge that no longer exists.
 */
export function RecoveryCodeForm({
  inputId,
  onRedeem,
  onRedeemed,
  onVerified,
}: RecoveryCodeFormProps) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  /**
   * يحدّث الجلسة بعد استهلاك الرمز، ويخبر المتصل إن نجحت.
   *
   * GoTrue answers with an `error` field instead of throwing, so both shapes
   * have to be read: a rejected promise and a resolved `{ error }` mean the
   * same thing to the user.
   */
  async function refreshSession(): Promise<boolean> {
    try {
      const { error: refreshError } = await supabase.auth.refreshSession();
      if (!refreshError) return true;
      console.warn("[mfa] session refresh after recovery failed", refreshError);
    } catch (cause) {
      console.warn("[mfa] session refresh after recovery failed", cause);
    }
    return false;
  }

  /**
   * يستبدل الرمز عند الخادم ثم يحدّث الجلسة، ويعلن ما حدث.
   *
   * A refresh failure is not a bad code: the code has already been consumed,
   * so telling the user to try again would send them into a dead end. They are
   * asked to reload instead, and the caller is not notified with a stale token.
   */
  async function completeRecovery(normalised: string): Promise<void> {
    try {
      const outcome = await onRedeem(normalised);
      if (!outcome.ok) {
        setError(
          t(
            outcome.reason === "rate_limited"
              ? "mfa.recovery.error.rateLimited"
              : "mfa.recovery.error.invalid",
          ),
        );
        return;
      }
    } catch (cause) {
      console.warn("[mfa] recovery code was not accepted", cause);
      setError(t("mfa.error.generic"));
      return;
    }
    setCode("");
    onRedeemed?.();
    if (!(await refreshSession())) {
      setNotice("refreshFailed");
      return;
    }
    setNotice("removed");
  }

  /**
   * يرسل الرمز بعد ضبط شكله، ويفرّق بين الرمز الخاطئ وتجاوز عدد المحاولات.
   */
  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const normalised = normalizeRecoveryCode(code);
    if (!/^[A-Z2-9]{8}$/.test(normalised)) {
      setError(t("mfa.recovery.error.code"));
      return;
    }
    setBusy(true);
    try {
      await completeRecovery(normalised);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4" onSubmit={(event) => void onSubmit(event)}>
      {notice === null && (
        <label htmlFor={inputId} className="grid gap-1.5 text-sm font-medium">
          {t("mfa.recovery.code")}
          <input
            id={inputId}
            inputMode="text"
            autoComplete="one-time-code"
            maxLength={12}
            dir="ltr"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            className="w-full rounded-[12px] border border-input bg-background px-3 py-2.5 font-mono tracking-[0.2em] outline-none focus:border-accent focus:ring-2 focus:ring-ring/25"
          />
        </label>
      )}
      {error && (
        <p
          className="rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          role="alert"
        >
          {error}
        </p>
      )}
      {notice === "removed" && (
        <div className="grid gap-3">
          <p
            className="rounded-[12px] border border-emerald-600/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-400"
            role="status"
          >
            {t("mfa.recovery.removed")}
          </p>
          {/*
           * The notice is only readable if the screen survives it, so the
           * hand-over to the caller waits for this button instead of running
           * the moment the code is accepted.
           */}
          <Button type="button" onClick={onVerified}>
            {t("mfa.recovery.continue")}
          </Button>
        </div>
      )}
      {notice === "refreshFailed" && (
        <p
          className="rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          role="status"
        >
          {t("mfa.recovery.refreshFailed")}
        </p>
      )}
      {notice === null && (
        <Button type="submit" disabled={busy} className="py-6">
          {busy ? t("mfa.submitting") : t("mfa.recovery.submit")}
        </Button>
      )}
    </form>
  );
}
