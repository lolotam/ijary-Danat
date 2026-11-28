import type { Factor } from "@supabase/supabase-js";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import {
  disableTotpFactor,
  discardUnverifiedTotp,
  enrollTotp,
  listTotpFactors,
  verifyTotpCode,
  type TotpEnrollment,
} from "@/auth/mfa";
import { TotpCodeForm, TotpEnrollmentDetails } from "@/components/auth/TotpCodeForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormattedDate } from "@/components/ui/formatted-date";
import { useI18n } from "@/i18n/provider";

export interface TwoFactorSettingsProps {
  /**
   * التحقق بخطوتين إلزامي لهذا الحساب، فلا يظهر زر الإيقاف.
   *
   * The super admin's panel refuses every session below `aal2`, so removing
   * the only factor would lock the account out of the panel it is used from.
   */
  mandatory: boolean;
}

/** ما يعرضه قسم التحقق بخطوتين. */
type View =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "off" }
  | { kind: "enrolling"; enrollment: TotpEnrollment }
  | { kind: "on"; factors: Factor[] }
  | { kind: "disabling"; factors: Factor[]; factorId: string };

/**
 * قسم «التحقق بخطوتين» في صفحة الحساب: الحالة والتفعيل والإيقاف وقائمة العوامل.
 *
 * Shared by the company panel, the renter portal and the super admin panel.
 * Enabling shows a QR code and the text secret, and only counts once the first
 * code is accepted; disabling asks for a fresh code first, so a session left
 * open on someone else's screen cannot switch the protection off on its own.
 */
export function TwoFactorSettings({ mandatory }: TwoFactorSettingsProps) {
  const { t } = useI18n();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [notice, setNotice] = useState<string | null>(null);

  /**
   * يعيد قراءة العوامل ويعرض الحالة المناسبة لها.
   */
  const reload = useCallback(async () => {
    try {
      const { verified } = await listTotpFactors();
      setView(verified.length > 0 ? { kind: "on", factors: verified } : { kind: "off" });
    } catch (cause) {
      console.warn("[account/2fa] listing factors failed", cause);
      setView({ kind: "failed" });
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  /**
   * يحذف التسجيلات غير المكتملة ثم يبدأ تسجيلاً جديداً.
   */
  async function startEnrollment() {
    setNotice(null);
    setView({ kind: "loading" });
    try {
      const { unverified } = await listTotpFactors();
      await discardUnverifiedTotp(unverified);
      setView({ kind: "enrolling", enrollment: await enrollTotp() });
    } catch (cause) {
      console.warn("[account/2fa] enrollment failed", cause);
      setView({ kind: "failed" });
    }
  }

  /**
   * يلغي تسجيلاً لم يُؤكَّد بعد، فلا يبقى عامل معلّق في الحساب.
   */
  async function cancelEnrollment(enrollment: TotpEnrollment) {
    setView({ kind: "loading" });
    try {
      const { unverified } = await listTotpFactors();
      await discardUnverifiedTotp(unverified.filter((factor) => factor.id === enrollment.factorId));
    } catch (cause) {
      console.warn("[account/2fa] discarding the pending factor failed", cause);
    }
    await reload();
  }

  let body: React.ReactNode;
  switch (view.kind) {
    case "loading":
      body = (
        <p className="text-sm text-muted-foreground" role="status">
          {t("common.loading")}
        </p>
      );
      break;
    case "failed":
      body = (
        <div className="space-y-3">
          <p className="text-sm text-destructive" role="alert">
            {t("mfa.error.generic")}
          </p>
          <Button variant="outline" onClick={() => void reload()}>
            {t("account.2fa.retry")}
          </Button>
        </div>
      );
      break;
    case "off":
      body = (
        <div className="space-y-4">
          <p className="text-sm leading-6 text-muted-foreground">{t("account.2fa.offHint")}</p>
          <Button onClick={() => void startEnrollment()}>{t("account.2fa.enable")}</Button>
        </div>
      );
      break;
    case "enrolling":
      body = (
        <div className="max-w-md space-y-5">
          <TotpEnrollmentDetails enrollment={view.enrollment} />
          <TotpCodeForm
            inputId="account-2fa-enroll-code"
            submitLabel={t("account.2fa.confirmEnable")}
            onCode={async (code) => {
              await verifyTotpCode(view.enrollment.factorId, code);
              setNotice(t("account.2fa.enabled"));
              await reload();
            }}
          />
          <Button variant="ghost" onClick={() => void cancelEnrollment(view.enrollment)}>
            {t("common.cancel")}
          </Button>
        </div>
      );
      break;
    case "on":
    case "disabling":
      body = (
        <div className="space-y-5">
          <ul className="divide-y rounded-lg border">
            {view.factors.map((factor) => (
              <li key={factor.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm font-medium" dir="ltr">
                  {factor.friendly_name || t("account.2fa.factorFallback")}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t("account.2fa.addedOn")} <FormattedDate value={factor.created_at} />
                </span>
              </li>
            ))}
          </ul>
          {mandatory ? (
            <p className="text-sm text-muted-foreground">{t("account.2fa.mandatory")}</p>
          ) : view.kind === "on" ? (
            <Button
              variant="outline"
              onClick={() => {
                setNotice(null);
                setView({ kind: "disabling", factors: view.factors, factorId: view.factors[0].id });
              }}
            >
              <ShieldOff className="size-4" />
              {t("account.2fa.disable")}
            </Button>
          ) : (
            <div className="max-w-md space-y-3">
              <p className="text-sm leading-6">{t("account.2fa.disableHint")}</p>
              <TotpCodeForm
                inputId="account-2fa-disable-code"
                submitLabel={t("account.2fa.confirmDisable")}
                onCode={async (code) => {
                  await disableTotpFactor(view.factorId, code);
                  setNotice(t("account.2fa.disabled"));
                  await reload();
                }}
              />
              <Button
                variant="ghost"
                onClick={() => setView({ kind: "on", factors: view.factors })}
              >
                {t("common.cancel")}
              </Button>
            </div>
          )}
        </div>
      );
      break;
  }

  const enabled = view.kind === "on" || view.kind === "disabling";

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="size-5 text-accent" />
          {t("account.2fa.title")}
        </CardTitle>
        {(enabled || view.kind === "off") && (
          <Badge variant={enabled ? "default" : "secondary"}>
            {enabled ? t("account.2fa.statusOn") : t("account.2fa.statusOff")}
          </Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {notice && (
          <p className="text-sm text-emerald-700 dark:text-emerald-400" role="status">
            {notice}
          </p>
        )}
        {body}
      </CardContent>
    </Card>
  );
}
