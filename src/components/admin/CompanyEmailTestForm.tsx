import { useEffect, useRef, useState, type FormEvent } from "react";
import { Send } from "lucide-react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { sendCompanyTestEmail } from "@/fns/companyEmailSettings";
import { useI18n } from "@/i18n/provider";
import {
  emailRevisionKey,
  emailTestErrorKey,
  sentWithOtherSettings,
  type EmailTestSender,
} from "@/lib/emailTestErrors";

const testRecipientSchema = z.string().trim().email();

/** ناتج اختبار معروض: رسالته، والمُرسِل المستعمل عند النجاح، ومفتاح الإعدادات التي أُنتج تحتها. */
type TestOutcome = {
  ok: boolean;
  message: string;
  sender?: EmailTestSender;
  key?: string;
};

/**
 * نموذج إرسال بريد اختباري متزامن عبر الخيار المحفوظ للشركة.
 *
 * Kept outside the main settings `<form>` so submitting a test email never
 * submits or validates unsaved credential edits. It shares the card's
 * operation lock: `onSendStart` refuses a send while a save or reload runs.
 * A success names the From and Reply-To the server actually used, since the
 * card's preview can be stale (another admin's save, a changed company
 * email); a refetch therefore leaves it in place. It also carries the settings
 * revision it was sent with, and says so whenever that or its addresses
 * differ from what is shown (a rotated credential or switched provider keeps
 * the same addresses; a new company email changes Reply-To alone), or when the
 * revision is unknown, rather than passing as a test of the displayed settings. `resultKey` changes when
 * this card saves or reloads settings, and that clears the result: it would
 * otherwise sit under the newly saved values it never tested. A send
 * remembers the generation it started in and its response is dropped once the
 * key has changed since; the generation advances in an effect (committed
 * renders only) and on every change, so A -> B -> A still drops it. A result
 * is also tagged with its key and rendered only under that key.
 */
export function CompanyEmailTestForm({
  disabled,
  onSendStart,
  resultKey,
  shownSender,
}: {
  disabled?: boolean;
  /** يأخذ قفل البطاقة ويعيد دالة تحريره، أو null إن كانت عملية أخرى جارية. */
  onSendStart?: () => (() => void) | null;
  /** يتغيّر عند كل حفظ أو إعادة تحميل من البطاقة؛ تغيّره يمسح الناتج. */
  resultKey?: string;
  /** المُرسِل المعروض الآن، لتنبيه النتيجة إن أُرسلت بغيره. */
  shownSender?: EmailTestSender;
}) {
  const { t } = useI18n();
  const [recipient, setRecipient] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<TestOutcome | null>(null);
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
    const publish = (next: Omit<TestOutcome, "key">) => {
      if (generation.current === sentGeneration) setResult({ ...next, key: sentKey });
    };
    setSending(true);
    setResult(null);
    try {
      const response = await sendCompanyTestEmail({ data: { to: parsed.data } });
      publish(
        response.ok
          ? {
              ok: true,
              message: t("emailSender.test.success"),
              sender: {
                from: response.from,
                replyTo: response.replyTo,
                // An older server sends no revision: unknown, never a match.
                revisionKey: response.revision ? emailRevisionKey(response.revision) : null,
              },
            }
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
          {shownResult.sender ? (
            <span className="mt-0.5 block text-muted-foreground">
              {t("emailSender.from")}: <span dir="ltr">{shownResult.sender.from}</span>
              {" · "}
              {t("emailSender.replyTo")}: <span dir="ltr">{shownResult.sender.replyTo ?? "—"}</span>
            </span>
          ) : null}
          {shownResult.sender &&
          (!shownSender || sentWithOtherSettings(shownResult.sender, shownSender)) ? (
            <span className="mt-0.5 block text-amber-700">
              {t("emailSender.test.otherSettings")}
            </span>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
