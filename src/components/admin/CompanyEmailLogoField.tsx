import { useState } from "react";
import { Save } from "lucide-react";
import { toast } from "sonner";

import { ImageSourceInput } from "@/components/admin/ImageSourceInput";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";

/**
 * محرّر شعار البريد للشركة (`companies.email_logo_url`): رفع صورة أو لصق رابط، ثم حفظ.
 *
 * Held as a draft rather than written on change: `ImageSourceInput` fires
 * `onChange` for every keystroke of a pasted URL. Saving an empty value stores
 * `null`, which clears the logo, as the removed `ProviderConfigCard` did.
 */
export function CompanyEmailLogoField({
  emailLogoUrl,
  onSave,
  disabled,
}: {
  emailLogoUrl: string | null | undefined;
  onSave: (url: string | null) => Promise<void>;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const current = draft ?? emailLogoUrl ?? "";
  const changed = draft !== null && draft.trim() !== (emailLogoUrl ?? "");

  /**
   * يحفظ الشعار المعدّل، والقيمة الفارغة تمسحه.
   *
   * The input and the uploader stay live while the save runs, so a URL typed
   * or an upload finished meanwhile is a newer draft: only the draft that was
   * submitted is cleared when the save resolves.
   */
  async function handleSave() {
    if (draft === null) return;
    const submitted = draft;
    setSaving(true);
    try {
      await onSave(submitted.trim() || null);
      setDraft((latest) => (latest === submitted ? null : latest));
      toast.success(t("emailSender.logo.saved"));
    } catch {
      toast.error(t("emailSender.logo.saveError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2 border-t pt-4">
      <Label htmlFor="company-email-logo-url">{t("providerField.emailLogo")}</Label>
      <ImageSourceInput
        inputId="company-email-logo-url"
        value={current}
        onChange={setDraft}
        bucket="branding"
        folder="email-logo"
        maxDimension={480}
        canUpload={!disabled}
        uploadHint={t("providerField.emailLogoHint")}
      />
      <Button
        type="button"
        variant="outline"
        disabled={disabled || saving || !changed}
        onClick={() => void handleSave()}
      >
        <Save className="size-4" />
        <span className="ms-1.5">{saving ? t("common.loading") : t("emailSender.logo.save")}</span>
      </Button>
    </div>
  );
}
