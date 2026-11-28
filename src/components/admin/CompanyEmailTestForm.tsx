import { useState, type FormEvent } from "react";
import { Send } from "lucide-react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { sendCompanyTestEmail } from "@/fns/companyEmailSettings";
import { useI18n } from "@/i18n/provider";

const testRecipientSchema = z.string().trim().email();

/**
 * يترجم رموز أخطاء إرسال البريد الاختباري إلى رسائل مفهومة للمستخدم.
 */
function mapTestEmailError(raw: string | undefined, t: (key: string) => string): string {
  if (!raw) return t("emailSender.test.failed");
  if (raw.includes("EMAIL_TEST_RATE_LIMITED")) return t("emailSender.error.rateLimited");
  if (raw.includes("EMAIL_SECRET_REQUIRED")) return t("emailSender.error.secretRequired");
  if (raw.includes("SMTP_HOST_FORBIDDEN")) return t("emailSender.error.hostForbidden");
  if (raw.includes("EMAIL_TEST_AUTH_FAILED")) return t("emailSender.error.authFailed");
  return t("emailSender.test.failed");
}

/**
 * نموذج إرسال بريد اختباري متزامن عبر الخيار المحفوظ للشركة.
 *
 * Kept outside the main settings `<form>` so submitting a test email never
 * submits or validates unsaved credential edits.
 */
export function CompanyEmailTestForm({ disabled }: { disabled?: boolean }) {
  const { t } = useI18n();
  const [recipient, setRecipient] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  /** يتحقق من عنوان المستلم ويرسل طلب الاختبار إلى الخادم. */
  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = testRecipientSchema.safeParse(recipient);
    if (!parsed.success) {
      setResult({ ok: false, message: t("emailSender.error.invalidEmail") });
      return;
    }

    setSending(true);
    setResult(null);
    try {
      const response = await sendCompanyTestEmail({ data: { to: parsed.data } });
      if (response.ok) {
        setResult({ ok: true, message: t("emailSender.test.success") });
      } else {
        setResult({ ok: false, message: mapTestEmailError(response.error, t) });
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : undefined;
      setResult({ ok: false, message: mapTestEmailError(raw, t) });
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-2 border-t pt-4">
      <div className="space-y-1">
        <Label htmlFor="company-email-test-to">{t("emailSender.test.title")}</Label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            id="company-email-test-to"
            type="email"
            dir="ltr"
            disabled={disabled || sending}
            value={recipient}
            onChange={(event) => setRecipient(event.target.value)}
            placeholder={t("emailSender.test.recipientPlaceholder")}
            aria-label={t("emailSender.test.recipient")}
            className="sm:max-w-xs"
          />
          <Button type="submit" variant="outline" disabled={disabled || sending}>
            <Send className="size-4" />
            <span className="ms-1.5">
              {sending ? t("emailSender.test.sending") : t("emailSender.test.send")}
            </span>
          </Button>
        </div>
      </div>

      {result ? (
        <p
          role={result.ok ? "status" : "alert"}
          className={result.ok ? "text-xs text-emerald-700" : "text-xs text-destructive"}
        >
          {result.message}
        </p>
      ) : null}
    </form>
  );
}
