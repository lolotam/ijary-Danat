import { useEffect, useRef, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Save } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  CompanyEmailOptionFields,
  type EmailSettingsFormValues,
} from "@/components/admin/CompanyEmailOptionFields";
import { CompanyEmailLogoField } from "@/components/admin/CompanyEmailLogoField";
import { CompanyEmailTestForm } from "@/components/admin/CompanyEmailTestForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  saveCompanyEmailSettings,
  type SaveCompanyEmailSettingsInput,
} from "@/fns/companyEmailSettings";
import type { EmailSenderStatus } from "@/fns/emailSenderStatus";
import { useI18n } from "@/i18n/provider";
import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";

/**
 * مخطّط التحقق لنموذج إعدادات البريد في المتصفح: يتحقق من حقول الخيار المختار فقط.
 */
const emailSettingsFormSchema = z
  .object({
    option: z.enum(["platform", "resend", "smtp"]),
    resendFromEmail: z.string(),
    smtpFromEmail: z.string(),
    apiKey: z.string(),
    webhookSecret: z.string(),
    host: z.string(),
    port: z.string(),
    user: z.string(),
    password: z.string(),
  })
  .superRefine((values, ctx) => {
    if (values.option === "platform") return;

    const fromField = values.option === "resend" ? "resendFromEmail" : "smtpFromEmail";
    if (!z.string().trim().email().safeParse(values[fromField]).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [fromField],
        message: "emailSender.error.invalidEmail",
      });
    }

    if (values.option === "smtp") {
      if (!values.host.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["host"],
          message: "emailSender.error.requiredField",
        });
      }
      const port = Number(values.port);
      if (!(ALLOWED_SMTP_PORTS as readonly number[]).includes(port)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["port"],
          message: "emailSender.error.invalidPort",
        });
      }
      if (!values.user.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["user"],
          message: "emailSender.error.requiredField",
        });
      }
    }
  });

/** إصدار صف كل مزوّد خاص الذي بُنيت منه قيم النموذج. */
type SettingsRevision = EmailSenderStatus["revision"];

/** قبل وصول الحالة: لا صف معروف لأي مزوّد. */
const NO_REVISION: SettingsRevision = { resend: null, smtp: null };

/**
 * يبني حمولة الحفظ لخادم إعدادات البريد، مع إسقاط الأسرار الفارغة للإبقاء على المحفوظ منها،
 * ومعها إصدار صف المزوّد الذي بُني منه النموذج ليرفض الخادم نموذجاً قديماً.
 */
function buildSavePayload(
  values: EmailSettingsFormValues,
  revision: SettingsRevision,
): SaveCompanyEmailSettingsInput {
  if (values.option === "platform") {
    return { option: "platform" };
  }
  if (values.option === "resend") {
    return {
      option: "resend",
      fromEmail: values.resendFromEmail.trim(),
      ...(values.apiKey.trim() ? { apiKey: values.apiKey.trim() } : {}),
      ...(values.webhookSecret.trim() ? { webhookSecret: values.webhookSecret.trim() } : {}),
      expectedRevision: revision.resend,
    };
  }
  return {
    option: "smtp",
    fromEmail: values.smtpFromEmail.trim(),
    host: values.host.trim(),
    port: Number(values.port),
    user: values.user.trim(),
    // Password keeps edge spaces when provided; blank/whitespace-only is omitted.
    ...(values.password.trim() ? { password: values.password } : {}),
    expectedRevision: revision.smtp,
  };
}

/**
 * يبني قيم النموذج من حالة المُرسِل المحفوظة، مع مسودة «من» مستقلة لكل مزوّد وأسرار فارغة.
 */
function formValuesFromStatus(status: EmailSenderStatus | undefined): EmailSettingsFormValues {
  return {
    option: status?.option ?? "platform",
    resendFromEmail: status?.savedFrom?.resend ?? "",
    smtpFromEmail: status?.savedFrom?.smtp ?? "",
    apiKey: "",
    webhookSecret: "",
    host: status?.smtp?.host ?? "",
    port: String(status?.smtp?.port ?? 587),
    user: status?.smtp?.user ?? "",
    password: "",
  };
}

/**
 * يترجم أخطاء حفظ إعدادات البريد إلى رسائل واضحة للمستخدم.
 */
function mapSaveError(error: unknown, t: (key: string) => string): string {
  const raw = error instanceof Error ? error.message : "";
  if (raw.includes("EMAIL_SECRET_REQUIRED")) return t("emailSender.error.secretRequired");
  if (raw.includes("EMAIL_SETTINGS_CONFLICT")) return t("emailSender.error.settingsConflict");
  if (raw.includes("SMTP_HOST_FORBIDDEN")) return t("emailSender.error.hostForbidden");
  if (raw.includes("SMTP_PORT_NOT_ALLOWED")) return t("emailSender.error.invalidPort");
  if (raw.includes("PLATFORM_EMAIL_UNAVAILABLE"))
    return t("emailSender.option.platformUnavailable");
  return t("common.error");
}

/**
 * بطاقة إعدادات إرسال البريد للشركة: اختيار واحد من ثلاثة (المنصة / Resend / SMTP) واختبار الإرسال.
 *
 * Replaces the read-only `EmailSenderStatusCard` and the old generic email
 * provider cards so there is a single place to configure email. Secret fields
 * are never prefilled; only `last4` is shown as a placeholder.
 */
export function CompanyEmailSettingsCard({
  failed,
  loading,
  status,
  canSave = true,
  onSaved,
  emailLogoUrl,
  onSaveEmailLogo,
}: {
  failed: boolean;
  loading: boolean;
  status?: EmailSenderStatus;
  canSave?: boolean;
  onSaved?: () => void;
  /** `companies.email_logo_url`؛ يُحفظ عبر مسار تحديث الشركة لا عبر إعدادات المُرسِل. */
  emailLogoUrl?: string | null;
  onSaveEmailLogo?: (url: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const form = useForm<EmailSettingsFormValues>({
    resolver: zodResolver(emailSettingsFormSchema),
    defaultValues: formValuesFromStatus(status),
  });

  // Read during render so react-hook-form tracks dirtiness; the effect below
  // needs the value of the render that delivered the new status.
  const { isDirty } = form.formState;
  const editedRef = useRef(isDirty);
  editedRef.current = isDirty;
  // The revision the edits were made against. A refetch that arrives while
  // the admin has edits keeps the old one, so a save of those edits after
  // another admin's save is refused (`EMAIL_SETTINGS_CONFLICT`) instead of
  // mixing them with the newer stored settings.
  const revisionRef = useRef<SettingsRevision>(status?.revision ?? NO_REVISION);

  // `keepDirtyValues`: a refetch (after a save, or a window refocus) fills only
  // the fields the admin has not touched, so an edit made after a save is not
  // overwritten when the saved status arrives. A save makes its own values the
  // new baseline (see `handleSave`), so the fields it saved count as clean.
  useEffect(() => {
    if (!status) return;
    if (!editedRef.current) revisionRef.current = status.revision;
    form.reset(formValuesFromStatus(status), { keepDirtyValues: true });
  }, [form, status]);

  const selectedOption = form.watch("option");
  const platformUnavailable = status ? !status.platformAvailable : false;
  // Every input is locked while a save runs: the reset after it makes the
  // submitted values the baseline, and an option picked mid-save would be lost.
  const locked = !canSave || saving;

  /** يحفظ الخيار وبيانات الاعتماد عبر دالة الخادم ويعيد تصفير حقول الأسرار. */
  async function handleSave(values: EmailSettingsFormValues) {
    setSaveError(null);
    if (values.option === "platform" && platformUnavailable) {
      setSaveError(t("emailSender.option.platformUnavailable"));
      return;
    }
    setSaving(true);
    try {
      const saved = await saveCompanyEmailSettings({
        data: buildSavePayload(values, revisionRef.current),
      });
      // The row this save wrote is now at the returned version; edits typed
      // before the refetch lands are made against it.
      if (saved.option !== "platform") {
        revisionRef.current = { ...revisionRef.current, [saved.option]: saved.secretsVersion };
      }
      // The saved values become the clean baseline; anything typed from here on
      // is dirty and survives the refetch that `onSaved` triggers.
      form.reset({ ...values, apiKey: "", webhookSecret: "", password: "" });
      toast.success(t("emailSender.saved"));
      onSaved?.();
    } catch (error) {
      setSaveError(mapSaveError(error, t));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader className="border-b p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">{t("emailSender.title")}</CardTitle>
            <CardDescription>{t("emailSender.subtitle")}</CardDescription>
          </div>
          {!loading && !failed && status ? (
            <Badge variant={status.configured ? "default" : "secondary"}>
              {status.configured
                ? t("emailSender.configuredBadge")
                : t("emailSender.notConfiguredBadge")}
            </Badge>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-4 p-4 text-sm">
        {loading ? (
          <p className="text-muted-foreground">{t("common.loading")}</p>
        ) : failed ? (
          <p className="text-destructive">{t("emailSender.loadError")}</p>
        ) : (
          <>
            <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
              <p>
                <span>{t("emailSender.from")}: </span>
                <span dir="ltr" className="font-medium text-foreground">
                  {status?.from ?? "—"}
                </span>
              </p>
              <p>
                <span>{t("emailSender.replyTo")}: </span>
                <span dir="ltr" className="font-medium text-foreground">
                  {status?.replyTo ?? "—"}
                </span>
              </p>
            </div>

            <form
              onSubmit={(event) => void form.handleSubmit(handleSave)(event)}
              className="space-y-4"
            >
              <Controller
                control={form.control}
                name="option"
                render={({ field }) => (
                  <RadioGroup
                    value={field.value}
                    onValueChange={(value) => field.onChange(value)}
                    className="grid gap-2"
                  >
                    <label
                      htmlFor="email-option-platform"
                      className={`flex items-start gap-3 rounded-lg border p-3 ${
                        platformUnavailable ? "cursor-not-allowed opacity-60" : "cursor-pointer"
                      }`}
                    >
                      <RadioGroupItem
                        id="email-option-platform"
                        value="platform"
                        disabled={platformUnavailable || locked}
                        className="mt-0.5"
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor="email-option-platform" className="font-medium">
                          {t("emailSender.option.platform")}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {platformUnavailable
                            ? t("emailSender.option.platformUnavailable")
                            : t("emailSender.option.platformDesc")}
                        </p>
                      </div>
                    </label>

                    <label
                      htmlFor="email-option-resend"
                      className="flex cursor-pointer items-start gap-3 rounded-lg border p-3"
                    >
                      <RadioGroupItem
                        id="email-option-resend"
                        value="resend"
                        disabled={locked}
                        className="mt-0.5"
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor="email-option-resend" className="font-medium">
                          {t("emailSender.option.resend")}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {t("emailSender.option.resendDesc")}
                        </p>
                      </div>
                    </label>

                    <label
                      htmlFor="email-option-smtp"
                      className="flex cursor-pointer items-start gap-3 rounded-lg border p-3"
                    >
                      <RadioGroupItem
                        id="email-option-smtp"
                        value="smtp"
                        disabled={locked}
                        className="mt-0.5"
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor="email-option-smtp" className="font-medium">
                          {t("emailSender.option.smtp")}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {t("emailSender.option.smtpDesc")}
                        </p>
                      </div>
                    </label>
                  </RadioGroup>
                )}
              />

              <CompanyEmailOptionFields
                option={selectedOption}
                status={status}
                register={form.register}
                errors={form.formState.errors}
                disabled={locked}
              />

              {saveError ? (
                <p role="alert" className="text-xs text-destructive">
                  {saveError}
                </p>
              ) : null}

              {!canSave ? (
                <p className="text-xs text-muted-foreground">
                  {t("emailSender.savePermissionHint")}
                </p>
              ) : null}

              <Button type="submit" disabled={locked}>
                <Save className="size-4" />
                <span className="ms-1.5">
                  {saving ? t("common.loading") : t("emailSender.saveButton")}
                </span>
              </Button>
            </form>

            {/* The server requires the same two permissions as Save. */}
            {canSave ? <CompanyEmailTestForm /> : null}

            {/* Passed only to a user who may update the company row (company.update). */}
            {onSaveEmailLogo ? (
              <CompanyEmailLogoField emailLogoUrl={emailLogoUrl} onSave={onSaveEmailLogo} />
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
