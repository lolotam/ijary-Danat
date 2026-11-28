import { useState } from "react";
import { Check, Copy } from "lucide-react";
import type { FieldErrors, UseFormRegister } from "react-hook-form";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { EmailSenderStatus, EmailSendingOption } from "@/fns/emailSenderStatus";
import { useI18n } from "@/i18n/provider";
import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";

/**
 * قيم نموذج إعدادات البريد للشركة في الواجهة.
 *
 * One From draft per provider: switching panels must never carry the Resend
 * address into the SMTP row, or back.
 */
export interface EmailSettingsFormValues {
  option: EmailSendingOption;
  resendFromEmail: string;
  smtpFromEmail: string;
  apiKey: string;
  webhookSecret: string;
  host: string;
  port: string;
  user: string;
  password: string;
}

/**
 * يعيد نص العنصر النائب لسرّ محفوظ بصيغة «•••• 1234» أو سلسلة فارغة عند غيابه.
 */
function last4Placeholder(last4?: string): string {
  return last4 ? `•••• ${last4}` : "";
}

/**
 * حقول خيار الإرسال الخاص (Resend أو SMTP) مع رابط Webhook وزر النسخ لـ Resend.
 *
 * Secret inputs are always `type="password"` with empty initial values; only the
 * stored `last4` is shown as a placeholder so a secret never reaches the DOM.
 */
export function CompanyEmailOptionFields({
  option,
  status,
  register,
  errors,
  disabled,
}: {
  option: EmailSendingOption;
  status?: EmailSenderStatus;
  register: UseFormRegister<EmailSettingsFormValues>;
  errors: FieldErrors<EmailSettingsFormValues>;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  if (option === "platform") {
    return null;
  }

  const webhookUrl =
    option === "resend" && status?.webhookPath
      ? typeof window !== "undefined"
        ? `${window.location.origin}${status.webhookPath}`
        : status.webhookPath
      : null;

  /** ينسخ رابط الـ Webhook إلى الحافظة ويعرض تأكيداً بصرياً. */
  async function handleCopyWebhook() {
    if (!webhookUrl || typeof navigator === "undefined" || !navigator.clipboard) return;
    await navigator.clipboard.writeText(webhookUrl);
    setCopied(true);
    toast.success(t("emailSender.copiedWebhook"));
    setTimeout(() => setCopied(false), 2000);
  }

  if (option === "resend") {
    return (
      <div className="space-y-3 rounded-lg border bg-muted/20 p-3">
        <div className="space-y-1">
          <Label htmlFor="email-resend-from">{t("emailSender.field.fromEmail")}</Label>
          <Input
            id="email-resend-from"
            type="email"
            dir="ltr"
            disabled={disabled}
            placeholder="billing@company.com"
            {...register("resendFromEmail")}
          />
          {errors.resendFromEmail?.message ? (
            <p className="text-xs text-destructive">{t(errors.resendFromEmail.message)}</p>
          ) : null}
        </div>

        <div className="space-y-1">
          <Label htmlFor="email-resend-api-key">{t("emailSender.field.apiKey")}</Label>
          <Input
            id="email-resend-api-key"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            disabled={disabled}
            placeholder={last4Placeholder(status?.last4.apiKey)}
            {...register("apiKey")}
          />
          <p className="text-xs text-muted-foreground">{t("emailSender.secretKeepHint")}</p>
        </div>

        <div className="space-y-1">
          <Label htmlFor="email-resend-webhook-secret">
            {t("emailSender.field.webhookSecret")}
          </Label>
          <Input
            id="email-resend-webhook-secret"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            disabled={disabled}
            placeholder={last4Placeholder(status?.last4.webhookSecret)}
            {...register("webhookSecret")}
          />
          <p className="text-xs text-muted-foreground">{t("emailSender.secretKeepHint")}</p>
        </div>

        {webhookUrl ? (
          <div className="space-y-1">
            <Label htmlFor="email-resend-webhook-url">{t("emailSender.webhookUrl")}</Label>
            <div className="flex items-center gap-2">
              <Input
                id="email-resend-webhook-url"
                readOnly
                dir="ltr"
                value={webhookUrl}
                className="font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleCopyWebhook()}
                aria-label={t("emailSender.copyWebhook")}
              >
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                <span className="ms-1.5">{t("emailSender.copyWebhook")}</span>
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3">
      <div className="space-y-1">
        <Label htmlFor="email-smtp-from">{t("emailSender.field.fromEmail")}</Label>
        <Input
          id="email-smtp-from"
          type="email"
          dir="ltr"
          disabled={disabled}
          placeholder="billing@company.com"
          {...register("smtpFromEmail")}
        />
        {errors.smtpFromEmail?.message ? (
          <p className="text-xs text-destructive">{t(errors.smtpFromEmail.message)}</p>
        ) : null}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="email-smtp-host">{t("emailSender.field.host")}</Label>
          <Input
            id="email-smtp-host"
            dir="ltr"
            disabled={disabled}
            placeholder="smtp.example.com"
            {...register("host")}
          />
          {errors.host?.message ? (
            <p className="text-xs text-destructive">{t(errors.host.message)}</p>
          ) : null}
        </div>

        <div className="space-y-1">
          <Label htmlFor="email-smtp-port">{t("emailSender.field.port")}</Label>
          <Input
            id="email-smtp-port"
            type="number"
            dir="ltr"
            list="email-smtp-port-options"
            disabled={disabled}
            {...register("port")}
          />
          <datalist id="email-smtp-port-options">
            {ALLOWED_SMTP_PORTS.map((allowed) => (
              <option key={allowed} value={allowed} />
            ))}
          </datalist>
          {errors.port?.message ? (
            <p className="text-xs text-destructive">{t(errors.port.message)}</p>
          ) : null}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="email-smtp-user">{t("emailSender.field.user")}</Label>
          <Input id="email-smtp-user" dir="ltr" disabled={disabled} {...register("user")} />
          {errors.user?.message ? (
            <p className="text-xs text-destructive">{t(errors.user.message)}</p>
          ) : null}
        </div>

        <div className="space-y-1">
          <Label htmlFor="email-smtp-password">{t("emailSender.field.password")}</Label>
          <Input
            id="email-smtp-password"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            disabled={disabled}
            placeholder={last4Placeholder(status?.last4.password)}
            {...register("password")}
          />
          <p className="text-xs text-muted-foreground">{t("emailSender.secretKeepHint")}</p>
        </div>
      </div>
    </div>
  );
}
