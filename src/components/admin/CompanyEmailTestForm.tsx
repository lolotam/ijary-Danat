import { useEffect, useRef, useState, type FormEvent } from "react";
import { Send } from "lucide-react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { sendCompanyTestEmail } from "@/fns/companyEmailSettings";
import { useI18n } from "@/i18n/provider";
import { emailTestErrorKey } from "@/lib/emailTestErrors";

const testRecipientSchema = z.string().trim().email();

/**
 * نموذج إرسال بريد اختباري متزامن عبر الخيار المحفوظ للشركة.
 *
 * Kept outside the main settings `<form>` so submitting a test email never
 * submits or validates unsaved credential edits. It shares the card's
 * operation lock: `onSendStart` refuses a send while a save or reload runs,
 * and a test result describes the saved settings, so it is cleared when
 * `resultKey` (the sender those settings send with) changes. A background refetch is not
 * under that lock, so a send remembers the generation it started in and its
 * response is dropped once any committed revision change has happened since:
 * it would report on settings the card no longer shows. The generation
 * advances in an effect (committed renders only, so an abandoned concurrent
 * render cannot drop a valid result) and on every change, so A -> B -> A
 * still drops a response sent under A. A result is also tagged with its key
 * and rendered only under that key, so it never flashes beside new settings.
 */
export function CompanyEmailTestForm({
  disabled,
  onSendStart,
  resultKey,
}: {
  disabled?: boolean;
  /** يأخذ قفل البطاقة ويعيد دالة تحريره، أو null إن كانت عملية أخرى جارية. */
  onSendStart?: () => (() => void) | null;
  /** مفتاح الإعدادات المحفوظة التي يصفها الناتج؛ تغيّره يمسح الناتج. */
  resultKey?: string;
}) {
  const { t } = useI18n();
  const [recipient, setRecipient] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; key?: string } | null>(null);
  // Shown only under the key it was produced for, checked in render: a new key
  // hides it in the very commit that brings the new settings, before the
  // clearing effect runs.
  const shownResult = result && result.key === resultKey ? result : null;
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setResult(null);
  }, [resultKey]);

  /** يتحقق من عنوان المستلم ويرسل طلب الاختبار إلى الخادم. */
  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A disabled button does not stop requestSubmit() or Enter in the field.
    if (disabled || sending) return;
    const parsed = testRecipientSchema.safeParse(recipient);
    if (!parsed.success) {
      setResult({ ok: false, message: t("emailSender.error.invalidEmail"), key: resultKey });
      return;
    }

    const release = onSendStart ? onSendStart() : () => {};
    if (!release) return;
    const sentGeneration = generation.current;
    const sentKey = resultKey;
    /** ينشر ناتج الإرسال ما لم تتغيّر الإعدادات المحفوظة منذ بدئه، ولو عادت لاحقاً. */
    const publish = (next: { ok: boolean; message: string }) => {
      if (generation.current === sentGeneration) setResult({ ...next, key: sentKey });
    };
    setSending(true);
    setResult(null);
    try {
      const response = await sendCompanyTestEmail({ data: { to: parsed.data } });
      publish(
        response.ok
          ? { ok: true, message: t("emailSender.test.success") }
          : { ok: false, message: t(emailTestErrorKey(response.error)) },
      );
    } catch {
      // A thrown error (network, permission) carries no code worth showing.
      publish({ ok: false, message: t("emailSender.test.failed") });
    } finally {
      setSending(false);
      release();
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

      {shownResult ? (
        <p
          role={shownResult.ok ? "status" : "alert"}
          className={shownResult.ok ? "text-xs text-emerald-700" : "text-xs text-destructive"}
        >
          {shownResult.message}
        </p>
      ) : null}
    </form>
  );
}
