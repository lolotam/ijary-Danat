import { useEffect, useRef, useState, type FormEvent } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { RefreshCw, Save } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  CompanyEmailOptionFields,
  type EmailSettingsFormValues,
} from "@/components/admin/CompanyEmailOptionFields";
import { CompanyEmailLogoField } from "@/components/admin/CompanyEmailLogoField";
import { CompanyEmailTestForm } from "@/components/admin/CompanyEmailTestForm";
import { useOperationLock } from "@/components/admin/useOperationLock";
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
import { useIntegrationVisibility } from "@/hooks/useIntegrationVisibility";
import { useI18n } from "@/i18n/provider";
import { emailRevisionKey } from "@/lib/emailTestErrors";
import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";
import { parseSmtpPort } from "@/lib/providers/types";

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
      // The stored-port rule, not `Number()`: a blank field must not pass as 0
      // and "0x24B" must not pass as 587.
      const port = parseSmtpPort(values.port);
      if (port === null || !(ALLOWED_SMTP_PORTS as readonly number[]).includes(port)) {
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

/** مراجعة إعدادات البريد (الخيار وإصدارا صفّي المزوّدين) التي بُنيت منها قيم النموذج. */
type SettingsRevision = EmailSenderStatus["revision"];

/** قبل وصول الحالة: خيار المنصة ولا صف معروف لأي مزوّد. */
const NO_REVISION: SettingsRevision = { option: "platform", resend: null, smtp: null };

/**
 * يبني حمولة الحفظ لخادم إعدادات البريد، مع إسقاط الأسرار الفارغة للإبقاء على المحفوظ منها،
 * ومعها مراجعة الإعدادات التي بُني منها النموذج ليرفض الخادم نموذجاً قديماً.
 *
 * Only called after the form schema accepted the values, so the port parses.
 */
function buildSavePayload(
  values: EmailSettingsFormValues,
  revision: SettingsRevision,
): SaveCompanyEmailSettingsInput {
  if (values.option === "platform") {
    return { option: "platform", expectedRevision: revision };
  }
  if (values.option === "resend") {
    return {
      option: "resend",
      fromEmail: values.resendFromEmail.trim(),
      ...(values.apiKey.trim() ? { apiKey: values.apiKey.trim() } : {}),
      ...(values.webhookSecret.trim() ? { webhookSecret: values.webhookSecret.trim() } : {}),
      expectedRevision: revision,
    };
  }
  return {
    option: "smtp",
    fromEmail: values.smtpFromEmail.trim(),
    host: values.host.trim(),
    port: parseSmtpPort(values.port) ?? 0,
    user: values.user.trim(),
    // Password keeps edge spaces when provided; blank/whitespace-only is omitted.
    ...(values.password.trim() ? { password: values.password } : {}),
    expectedRevision: revision,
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
    // A stored port that does not parse comes back null: leave it empty for
    // the admin to fill rather than showing 587.
    port: status?.smtp ? (status.smtp.port === null ? "" : String(status.smtp.port)) : "587",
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
  onReload,
  emailLogoUrl,
  onSaveEmailLogo,
}: {
  failed: boolean;
  loading: boolean;
  status?: EmailSenderStatus;
  canSave?: boolean;
  onSaved?: () => void;
  /** يعيد جلب حالة المُرسِل؛ يُستخدم بعد تعارض حفظ لإعادة بناء النموذج من الإعدادات الحالية. */
  onReload?: () => Promise<EmailSenderStatus | undefined>;
  /** `companies.email_logo_url`؛ يُحفظ عبر مسار تحديث الشركة لا عبر إعدادات المُرسِل. */
  emailLogoUrl?: string | null;
  onSaveEmailLogo?: (url: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const { isVisible, isLoading: visibilityLoading } = useIntegrationVisibility();
  const resendVisible = isVisible("email_resend");
  const smtpVisible = isVisible("email_smtp");
  const savedOptionHidden =
    status?.reason === "integration_hidden" ||
    (!visibilityLoading &&
      ((status?.option === "resend" && !resendVisible) ||
        (status?.option === "smtp" && !smtpVisible)));
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  // One lock for save, reload and the test email (see `useOperationLock`).
  const lock = useOperationLock();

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
  // Advances on every save or reload this card makes: a test result from
  // before it describes settings the admin has just replaced.
  const [settingsEpoch, setSettingsEpoch] = useState(0);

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
  // Every input is locked while a save or a reload runs: both reset the form
  // when they finish, so an edit or an option picked meanwhile would be lost.
  const busy = saving || reloading;
  const locked = !canSave || busy;
  // A test email only reads the saved settings, so fields stay editable while
  // it sends; Save and Reload wait for it.
  const actionsLocked = busy || testing;
  // The full-card error is for a first load that failed. A failed refetch
  // with a status already shown keeps the form, so a conflict can still be
  // retried from it.
  const loadFailed = failed && !status;

  /**
   * يأخذ القفل عند حدث الإرسال نفسه، قبل تحقق react-hook-form، ويثبّت المراجعة الملتقطة لحظتها.
   *
   * Validation is async: a lock taken only in `handleSave` would let a reload
   * finish in between and pair the validated (old) values with its fresh
   * revision, which defeats the conflict check. The revision captured here is
   * the one the validated values were read against. The lock is released
   * once `handleSubmit` settles, whatever the outcome: an invalid submission,
   * a finished save, or a submission react-hook-form drops because a status
   * refetch reset the form during validation (it then calls neither callback).
   */
  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const operation = lock.begin();
    if (operation === null) return;
    // Busy from this moment, not after validation: the fields lock while the
    // values are validated, so no edit can be typed after they were read and
    // then lost to the post-save reset.
    setSaving(true);
    const revision = revisionRef.current;
    void form
      .handleSubmit((values) => handleSave(values, revision))(event)
      .finally(() => {
        lock.end(operation);
        setSaving(false);
      });
  }

  /** يحفظ الخيار وبيانات الاعتماد عبر دالة الخادم ويعيد تصفير حقول الأسرار. */
  async function handleSave(values: EmailSettingsFormValues, revision: SettingsRevision) {
    if (values.option === "platform" && platformUnavailable) {
      setSaveError(t("emailSender.option.platformUnavailable"));
      return;
    }
    setSaveError(null);
    try {
      const saved = await saveCompanyEmailSettings({ data: buildSavePayload(values, revision) });
      // The settings are now at the option this save chose and, for an own
      // option, the row version it wrote; edits typed before the refetch lands
      // are made against that.
      revisionRef.current = {
        ...revision,
        option: saved.option,
        ...(saved.option !== "platform" ? { [saved.option]: saved.secretsVersion } : {}),
      };
      setSettingsEpoch((epoch) => epoch + 1);
      // The saved values become the clean baseline; anything typed from here on
      // is dirty and survives the refetch that `onSaved` triggers.
      form.reset({ ...values, apiKey: "", webhookSecret: "", password: "" });
      toast.success(t("emailSender.saved"));
      onSaved?.();
    } catch (error) {
      setSaveError(mapSaveError(error, t));
      setConflict(error instanceof Error && error.message.includes("EMAIL_SETTINGS_CONFLICT"));
    }
  }

  /**
   * يعيد جلب الإعدادات بعد تعارض ويبني النموذج ومراجعته منها معاً، فتُفقد التعديلات غير المحفوظة.
   *
   * Values and revision are replaced together: keeping the old edits with the
   * new revision would let the next save overwrite the other admin's change
   * without a conflict, which is the very thing the revision guards against.
   * A failed reload keeps the form, the conflict and this action, with an
   * inline error, so the admin can retry.
   */
  async function handleReload() {
    if (!onReload) return;
    const operation = lock.begin();
    if (operation === null) return;
    setReloading(true);
    try {
      const fresh = await onReload();
      if (!fresh) {
        setSaveError(t("emailSender.reloadError"));
        return;
      }
      revisionRef.current = fresh.revision;
      setSettingsEpoch((epoch) => epoch + 1);
      form.reset(formValuesFromStatus(fresh));
      setConflict(false);
      setSaveError(null);
    } catch {
      setSaveError(t("emailSender.reloadError"));
    } finally {
      lock.end(operation);
      setReloading(false);
    }
  }

  /**
   * يأخذ القفل لإرسال بريد اختباري ويعيد دالة تحريره، أو null إن كانت عملية أخرى جارية.
   */
  function startTest(): (() => void) | null {
    const operation = lock.begin();
    if (operation === null) return null;
    setTesting(true);
    return () => {
      lock.end(operation);
      setTesting(false);
    };
  }

  return (
    <Card>
      <CardHeader className="border-b p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">{t("emailSender.title")}</CardTitle>
            <CardDescription>{t("emailSender.subtitle")}</CardDescription>
          </div>
          {!loading && !loadFailed && status ? (
            <Badge variant={status.configured ? "default" : "secondary"}>
              {status.configured
                ? t("emailSender.configuredBadge")
                : status.reason === "integration_hidden"
                  ? t("integrationVisibility.emailPausedBadge")
                  : t("emailSender.notConfiguredBadge")}
            </Badge>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-4 p-4 text-sm">
        {loading ? (
          <p className="text-muted-foreground">{t("common.loading")}</p>
        ) : loadFailed ? (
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

            {failed && status && !saveError ? (
              <p role="status" className="text-xs text-amber-700">
                {t("emailSender.refreshWarning")}
              </p>
            ) : null}

            {savedOptionHidden ? (
              <p
                role="status"
                className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
              >
                {t("integrationVisibility.emailPausedNote")}
              </p>
            ) : null}

            <form onSubmit={handleFormSubmit} className="space-y-4">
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

                    {resendVisible ? (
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
                    ) : null}

                    {smtpVisible ? (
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
                    ) : null}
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

              {conflict && onReload ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={actionsLocked}
                  onClick={() => void handleReload()}
                >
                  <RefreshCw className="size-4" />
                  <span className="ms-1.5">{t("emailSender.reloadSettings")}</span>
                </Button>
              ) : null}

              {!canSave ? (
                <p className="text-xs text-muted-foreground">
                  {t("emailSender.savePermissionHint")}
                </p>
              ) : null}

              <Button type="submit" disabled={locked || testing}>
                <Save className="size-4" />
                <span className="ms-1.5">
                  {saving ? t("common.loading") : t("emailSender.saveButton")}
                </span>
              </Button>
            </form>

            {/* The server requires the same two permissions as Save. */}
            {canSave ? (
              <CompanyEmailTestForm
                disabled={busy}
                onSendStart={startTest}
                resultKey={String(settingsEpoch)}
                shownSender={{
                  revisionKey: emailRevisionKey(status?.revision ?? NO_REVISION),
                  from: status?.from ?? null,
                  replyTo: status?.replyTo ?? null,
                }}
              />
            ) : null}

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
