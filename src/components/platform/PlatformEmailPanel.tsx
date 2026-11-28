import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy, Send } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { PlatformEmailConfig } from "@/platform/platformEmail";
import { fetchPlatformEmailConfig, sendPlatformTestEmail } from "@/platform/platformEmailFns";

const testRecipientSchema = z.string().trim().email();

/**
 * يعرض سطر معلومة للقراءة فقط في بطاقة إعدادات بريد المنصة.
 */
function InfoRow({ label, value, ltr }: { label: string; value: string; ltr?: boolean }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b py-2 text-sm last:border-b-0">
      <span className="text-muted-foreground">{label}</span>
      <span dir={ltr ? "ltr" : undefined} className="font-medium">
        {value}
      </span>
    </div>
  );
}

/**
 * لوحة بريد المنصة للمشرف العام: عرض إعدادات البيئة (للقراءة فقط) وإرسال بريد اختباري مدقّق.
 */
export function PlatformEmailPanel() {
  const { t } = useI18n();
  const [config, setConfig] = useState<PlatformEmailConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [recipient, setRecipient] = useState("");
  const [sending, setSending] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    let mounted = true;
    fetchPlatformEmailConfig()
      .then((loaded) => {
        if (!mounted) return;
        setConfig(loaded);
        setLoadError(null);
      })
      .catch(() => {
        if (mounted) setLoadError(t("platformEmail.loadError"));
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [t]);

  const webhookUrl = config
    ? typeof window !== "undefined"
      ? `${window.location.origin}${config.webhookPath}`
      : config.webhookPath
    : "";

  /** ينسخ رابط الـ Webhook إلى الحافظة. */
  async function handleCopyWebhook() {
    if (!webhookUrl || typeof navigator === "undefined" || !navigator.clipboard) return;
    await navigator.clipboard.writeText(webhookUrl);
    setCopied(true);
    toast.success(t("emailSender.copiedWebhook"));
    setTimeout(() => setCopied(false), 2000);
  }

  /** يرسل رسالة الاختبار عبر مُرسِل المنصة ويعرض النتيجة. */
  async function handleTestSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = testRecipientSchema.safeParse(recipient);
    if (!parsed.success) {
      setTestResult({ ok: false, message: t("emailSender.error.invalidEmail") });
      return;
    }

    setSending(true);
    setTestResult(null);
    try {
      const response = await sendPlatformTestEmail({ to: parsed.data });
      if (response.ok) {
        setTestResult({ ok: true, message: t("platformEmail.testSuccess") });
      } else {
        setTestResult({ ok: false, message: response.error || t("platformEmail.testError") });
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : "";
      const message = raw.includes("EMAIL_TEST_RATE_LIMITED")
        ? t("platformEmail.testRateLimited")
        : raw || t("platformEmail.testError");
      setTestResult({ ok: false, message });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">{t("platformEmail.configTitle")}</CardTitle>
          <CardDescription>{t("platformEmail.configDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? (
            <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
          ) : loadError ? (
            <p className="text-sm text-destructive" role="alert">
              {loadError}
            </p>
          ) : config ? (
            <>
              <div>
                <InfoRow
                  label={t("platformEmail.provider")}
                  value={t(`platformEmail.provider.${config.provider}`)}
                />
                <InfoRow label={t("platformEmail.from")} value={config.from ?? "—"} ltr />
                {config.provider === "resend" ? (
                  <InfoRow
                    label={t("platformEmail.apiKeyLast4")}
                    value={config.apiKeyLast4 ? `•••• ${config.apiKeyLast4}` : "—"}
                    ltr
                  />
                ) : null}
                {config.provider === "smtp" ? (
                  <>
                    <InfoRow
                      label={t("platformEmail.smtpHost")}
                      value={config.smtpHost ?? "—"}
                      ltr
                    />
                    <InfoRow
                      label={t("platformEmail.smtpPort")}
                      value={config.smtpPort !== undefined ? String(config.smtpPort) : "—"}
                      ltr
                    />
                    <InfoRow
                      label={t("platformEmail.smtpUser")}
                      value={config.smtpUser ?? "—"}
                      ltr
                    />
                    <InfoRow
                      label={t("platformEmail.smtpPassLast4")}
                      value={config.smtpPassLast4 ? `•••• ${config.smtpPassLast4}` : "—"}
                      ltr
                    />
                  </>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b py-2 text-sm last:border-b-0">
                  <span className="text-muted-foreground">
                    {t("platformEmail.webhookConfigured")}
                  </span>
                  <Badge variant={config.webhookConfigured ? "default" : "secondary"}>
                    {config.webhookConfigured
                      ? t("platformEmail.webhookYes")
                      : t("platformEmail.webhookNo")}
                  </Badge>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="platform-email-webhook-url">{t("platformEmail.webhookPath")}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="platform-email-webhook-url"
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
            </>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">{t("platformEmail.testTitle")}</CardTitle>
          <CardDescription>{t("platformEmail.testDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(event) => void handleTestSend(event)} className="space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                id="platform-email-test-to"
                type="email"
                dir="ltr"
                disabled={sending}
                value={recipient}
                onChange={(event) => setRecipient(event.target.value)}
                placeholder="admin@ijary.app"
                aria-label={t("platformEmail.testRecipient")}
                className="sm:max-w-xs"
              />
              <Button type="submit" disabled={sending}>
                <Send className="size-4" />
                <span className="ms-1.5">
                  {sending ? t("emailSender.test.sending") : t("platformEmail.testSend")}
                </span>
              </Button>
            </div>
            {testResult ? (
              <p
                role={testResult.ok ? "status" : "alert"}
                className={testResult.ok ? "text-sm text-emerald-700" : "text-sm text-destructive"}
              >
                {testResult.message}
              </p>
            ) : null}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
