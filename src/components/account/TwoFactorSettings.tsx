import type { Factor } from "@supabase/supabase-js";
import { KeyRound, ShieldCheck, ShieldOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useAuth } from "@/auth/AuthProvider";
import {
  disableTotpFactor,
  discardUnverifiedTotp,
  enrollTotp,
  isSupportSessionToken,
  listTotpFactors,
  verifyTotpCode,
  type TotpEnrollment,
} from "@/auth/mfa";
import { RecoveryCodesDialog } from "@/components/account/RecoveryCodesDialog";
import { TotpCodeForm, TotpEnrollmentDetails } from "@/components/auth/TotpCodeForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormattedDate } from "@/components/ui/formatted-date";
import { useI18n } from "@/i18n/provider";

/**
 * ما يعيده الخادم بعد إنشاء مجموعة جديدة من رموز الاستعادة.
 *
 * A refusal is part of the shape, not an exception: the super admin's server
 * function mints codes only for a session that proved it still holds the
 * authenticator app, and answers `reverify_required` to the one that did not.
 */
export type RegenerateRecoveryCodesResult =
  | { codes: string[] }
  | { ok: false; reason: "reverify_required" };

/** ينشئ رموز استعادة جديدة ويعيد ما قرّره الخادم. */
export type RegenerateRecoveryCodes = () => Promise<RegenerateRecoveryCodesResult>;

export interface TwoFactorSettingsProps {
  /**
   * التحقق بخطوتين إلزامي لهذا الحساب، فلا يظهر زر الإيقاف.
   *
   * The super admin's panel refuses every session below `aal2`, so removing
   * the only factor would lock the account out of the panel it is used from.
   */
  mandatory: boolean;
  /**
   * ينشئ عشرة رموز استعادة جديدة عند التفعيل أو عند طلب المستخدم.
   *
   * Injected so the company and platform account routes can pass their own
   * server function; the settings section itself never imports a server file.
   */
  regenerateRecoveryCodes: RegenerateRecoveryCodes;
}

/** ما يعرضه قسم التحقق بخطوتين. */
type View =
  | { kind: "loading" }
  | { kind: "supportSession" }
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
 * Every new setup also produces recovery codes, shown once in a dialog; an
 * existing setup can replace them after an explicit confirmation.
 *
 * A support session — a super admin signed in as a company staff member —
 * never touches the account's sign-in factors: the section shows the notice
 * alone, with no buttons and no factor list. Enrolling a factor there would
 * plant an authenticator the staff member does not own and the super admin
 * keeps; removing one would strip the staff member's protection. Both change
 * another person's sign-in from a session that exists to look at their
 * account, not to administer it.
 */
export function TwoFactorSettings({ mandatory, regenerateRecoveryCodes }: TwoFactorSettingsProps) {
  const { t } = useI18n();
  const { session, loading } = useAuth();
  const [factorsView, setFactorsView] = useState<View>({ kind: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [codesError, setCodesError] = useState<string | null>(null);

  const supportSession = isSupportSessionToken(session?.access_token);
  // What is on screen: a support session shows the notice instead of the
  // factors, so the factor list is never read from GoTrue.
  const view: View = supportSession ? { kind: "supportSession" } : factorsView;

  /**
   * يعيد قراءة العوامل ويعرض الحالة المناسبة لها.
   */
  const reload = useCallback(async () => {
    try {
      const { verified } = await listTotpFactors();
      setFactorsView(verified.length > 0 ? { kind: "on", factors: verified } : { kind: "off" });
    } catch (cause) {
      console.warn("[account/2fa] listing factors failed", cause);
      setFactorsView({ kind: "failed" });
    }
  }, []);

  /**
   * ينشئ رموزاً جديدة ويعرضها، أو يوضح أن الإنشاء لم يتم.
   *
   * Regenerating wipes the previous set, so a failed call must never leave the
   * dialog open with codes that are no longer valid. A refusal from the server
   * — the session did not prove it still holds the authenticator app — is a
   * failure too: no codes were minted, so none are shown.
   */
  const openNewCodes = useCallback(async () => {
    setCodesError(null);
    try {
      const result = await regenerateRecoveryCodes();
      if (!("codes" in result)) {
        setCodesError(t("account.2fa.recoveryFailed"));
        return;
      }
      setCodes(result.codes);
    } catch (cause) {
      console.warn("[account/2fa] generating recovery codes failed", cause);
      setCodesError(t("account.2fa.recoveryFailed"));
    }
  }, [regenerateRecoveryCodes, t]);

  useEffect(() => {
    // The session is still resolving, so it is not yet known whether this is a
    // support session: the factors are not read before the answer arrives.
    if (loading || supportSession) return;
    void reload();
  }, [reload, loading, supportSession]);

  /**
   * يحذف التسجيلات غير المكتملة ثم يبدأ تسجيلاً جديداً.
   */
  async function startEnrollment() {
    setNotice(null);
    setFactorsView({ kind: "loading" });
    try {
      const { unverified } = await listTotpFactors();
      await discardUnverifiedTotp(unverified);
      setFactorsView({ kind: "enrolling", enrollment: await enrollTotp() });
    } catch (cause) {
      console.warn("[account/2fa] enrollment failed", cause);
      setFactorsView({ kind: "failed" });
    }
  }

  /**
   * يلغي تسجيلاً لم يُؤكَّد بعد، فلا يبقى عامل معلّق في الحساب.
   */
  async function cancelEnrollment(enrollment: TotpEnrollment) {
    setFactorsView({ kind: "loading" });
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
    case "supportSession":
      body = <p className="text-sm text-muted-foreground">{t("account.2fa.supportSession")}</p>;
      break;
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
              await openNewCodes();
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
                setFactorsView({
                  kind: "disabling",
                  factors: view.factors,
                  factorId: view.factors[0].id,
                });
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
                onClick={() => setFactorsView({ kind: "on", factors: view.factors })}
              >
                {t("common.cancel")}
              </Button>
            </div>
          )}
          {view.kind === "on" && (
            <Button
              variant="outline"
              onClick={() => {
                if (window.confirm(t("account.2fa.regenerateConfirm"))) void openNewCodes();
              }}
            >
              <KeyRound className="size-4" />
              {t("account.2fa.regenerate")}
            </Button>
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
        {view.kind !== "supportSession" && notice && (
          <p className="text-sm text-emerald-700 dark:text-emerald-400" role="status">
            {notice}
          </p>
        )}
        {view.kind !== "supportSession" && codesError && (
          <p className="text-sm text-destructive" role="alert">
            {codesError}
          </p>
        )}
        {body}
      </CardContent>
      {!supportSession && codes && (
        <RecoveryCodesDialog codes={codes} onSaved={() => setCodes(null)} />
      )}
    </Card>
  );
}
