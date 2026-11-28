import { useState } from "react";

import { parseTotpCode, type TotpEnrollment } from "@/auth/mfa";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";

export interface TotpCodeFormProps {
  /** معرّف حقل الرمز؛ فريد في الصفحة لأن الحقل قد يظهر في أكثر من مكان. */
  inputId: string;
  /** نص زر الإرسال قبل الضغط. */
  submitLabel: string;
  /**
   * ينفّذ العملية بالرمز الصحيح الشكل، ويرمي عند فشلها.
   *
   * The form owns the wording of a failure, so callers only throw; the
   * cause is logged here and never shown, since GoTrue's messages are English
   * and can say more than the person needs.
   */
  onCode: (code: string) => Promise<void>;
}

/**
 * يعرض حقل رمز التطبيق المكوّن من ستة أرقام ويسلّمه للمستدعي بعد التحقق من شكله.
 */
export function TotpCodeForm({ inputId, submitLabel, onCode }: TotpCodeFormProps) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * يرفض الرمز سيئ الشكل قبل أي طلب، ثم يمرّر الصحيح ويعرض فشل العملية.
   */
  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const parsed = parseTotpCode(code);
    if (!parsed) {
      setError(t("mfa.error.code"));
      return;
    }
    setBusy(true);
    try {
      await onCode(parsed);
      setCode("");
    } catch (cause) {
      console.warn("[mfa] code was not accepted", cause);
      setError(t("mfa.error.generic"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4" onSubmit={onSubmit}>
      <label htmlFor={inputId} className="grid gap-1.5 text-sm font-medium">
        {t("mfa.code")}
        <input
          id={inputId}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          dir="ltr"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          className="w-full rounded-[12px] border border-input bg-background px-3 py-2.5 font-mono tracking-[0.3em] outline-none focus:border-accent focus:ring-2 focus:ring-ring/25"
        />
      </label>
      {error && (
        <p
          className="rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          role="alert"
        >
          {error}
        </p>
      )}
      <Button type="submit" disabled={busy} className="py-6">
        {busy ? t("mfa.submitting") : submitLabel}
      </Button>
    </form>
  );
}

/**
 * يعرض رمز QR والسر النصي لعامل جديد ليضيفه المستخدم إلى تطبيق المصادقة.
 */
export function TotpEnrollmentDetails({ enrollment }: { enrollment: TotpEnrollment }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      <p className="text-sm leading-6">{t("mfa.enrollHint")}</p>
      <img
        src={enrollment.qrCode}
        alt={t("mfa.scan")}
        className="size-44 rounded-lg border border-border bg-white p-2"
      />
      <p className="text-xs text-muted-foreground">
        {t("mfa.secret")}:{" "}
        <code dir="ltr" className="select-all break-all font-mono text-sm text-foreground">
          {enrollment.secret}
        </code>
      </p>
    </div>
  );
}
