import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  discardUnverifiedTotp,
  enrollTotp,
  listTotpFactors,
  verifyTotpCode,
  type TotpEnrollment,
} from "@/auth/mfa";
import { RecoveryCodesDialog } from "@/components/account/RecoveryCodesDialog";
import type { RegenerateRecoveryCodes } from "@/components/account/TwoFactorSettings";
import { RecoveryCodeForm, type RedeemRecoveryCode } from "@/components/auth/RecoveryCodeForm";
import { TotpCodeForm, TotpEnrollmentDetails } from "@/components/auth/TotpCodeForm";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";

export interface SecondFactorScreenProps {
  /** معرّف حقل الرمز في هذه الشاشة. */
  inputId: string;
  /**
   * يسجّل عاملاً جديداً لمن لا يملك عاملاً مؤكَّداً.
   *
   * True for the super admin, whose second factor is mandatory. Staff and
   * renters only reach this screen once they own a verified factor, so for
   * them a missing factor is an error, not an invitation to enrol.
   */
  enrollWhenMissing: boolean;
  /**
   * يُستدعى بعد قبول الرمز وارتفاع الجلسة إلى `aal2`.
   *
   * After an enrolment it waits for the recovery codes: the hand-over runs
   * when the user confirms they saved them, or when their generation failed.
   */
  onVerified: () => void;
  /** يُنهي الجلسة لمن لا يستطيع إكمال الخطوة. */
  onSignOut: () => Promise<void>;
  /**
   * يستبدل رمز استعادة حين لا يتوفر تطبيق المصادقة.
   *
   * Absent means the panel does not offer a recovery path; the link is then
   * hidden instead of leading to a form that cannot submit anything.
   */
  onRedeemRecoveryCode?: RedeemRecoveryCode;
  /**
   * ينشئ رموز استعادة جديدة بعد نجاح تسجيل العامل الثاني.
   *
   * Injected so the screen never imports a server file: the platform route
   * passes its own server function, and a panel that issues no recovery
   * codes simply leaves the prop out.
   */
  regenerateRecoveryCodes?: RegenerateRecoveryCodes;
}

/** ما تعرضه الشاشة بعد قراءة عوامل المستخدم. */
type Step =
  | { kind: "loading" }
  | { kind: "challenge"; factorId: string }
  | { kind: "enroll"; enrollment: TotpEnrollment }
  | { kind: "failed" };

/**
 * شاشة العامل الثاني بعد كلمة المرور: تطلب الرمز، أو تسجّل عاملاً إن كان إلزامياً.
 *
 * Shared by the super admin's mandatory step (`/platform/mfa`) and the sign-in
 * challenge of company staff and renters, so every panel asks for the code in
 * the same words. An unverified leftover is removed before anything else; a
 * verified factor is challenged; enrolment happens only when it is mandatory.
 */
export function SecondFactorScreen({
  inputId,
  enrollWhenMissing,
  onVerified,
  onSignOut,
  onRedeemRecoveryCode,
  regenerateRecoveryCodes,
}: SecondFactorScreenProps) {
  const { t, dir } = useI18n();
  const started = useRef(false);
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [recovery, setRecovery] = useState(false);
  const [redeemed, setRedeemed] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [codesError, setCodesError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    /**
     * يحضّر عاملاً مؤكَّداً للتحقق أو يبدأ تسجيلاً جديداً حين يكون إلزامياً.
     */
    async function prepare() {
      try {
        const factors = await listTotpFactors();
        await discardUnverifiedTotp(factors.unverified);
        const verified = factors.verified[0];
        if (verified) {
          setStep({ kind: "challenge", factorId: verified.id });
        } else if (enrollWhenMissing) {
          setStep({ kind: "enroll", enrollment: await enrollTotp() });
        } else {
          setStep({ kind: "failed" });
        }
      } catch (cause) {
        console.warn("[mfa] factor preparation failed", cause);
        setStep({ kind: "failed" });
        started.current = false;
      }
    }

    void prepare();
  }, [enrollWhenMissing]);

  /**
   * يتحقق من الرمز بالعامل الجاهز ثم يبلغ المستدعي.
   *
   * After an enrolment the user still owes the platform a set of recovery
   * codes, so the hand-over to the caller waits for the codes dialog; the
   * screen would otherwise open a panel whose owner has no way back in if
   * the phone is lost.
   */
  async function onCode(code: string) {
    const factorId =
      step.kind === "challenge"
        ? step.factorId
        : step.kind === "enroll"
          ? step.enrollment.factorId
          : null;
    if (!factorId) throw new Error("No TOTP factor is ready for verification");
    await verifyTotpCode(factorId, code);
    if (step.kind !== "enroll" || !regenerateRecoveryCodes) {
      onVerified();
      return;
    }
    await issueRecoveryCodes(regenerateRecoveryCodes);
  }

  /**
   * ينشئ رموز الاستعادة بعد التسجيل ويعرضها مرة واحدة، ويسمح بالمتابعة إن فشل الإنشاء.
   *
   * A failed generation must not lock the user out of the panel they just
   * secured: the codes can be created later from the account page, so the
   * screen reports the failure and lets the user carry on. A refusal from the
   * server — the session did not prove it still holds the authenticator app —
   * is a failure of the same kind: no codes were minted, so none are shown.
   */
  async function issueRecoveryCodes(generate: RegenerateRecoveryCodes) {
    let newCodes: string[] = [];
    try {
      const result = await generate();
      if (!("codes" in result)) {
        setCodesError(t("mfa.recovery.generateFailed"));
        return;
      }
      newCodes = result.codes;
    } catch (cause) {
      console.warn("[mfa] recovery codes could not be created", cause);
    }
    // An empty set would leave the screen waiting for a dialog that never
    // opens, so it counts as a failure the user can carry on from.
    if (newCodes.length === 0) {
      setCodesError(t("mfa.recovery.generateFailed"));
      return;
    }
    setCodes(newCodes);
  }

  return (
    <div dir={dir} className="mx-auto grid min-h-dvh max-w-lg place-items-center px-4 py-10">
      <section className="w-full rounded-xl border border-border bg-card p-7 shadow-[var(--shadow-raised)]">
        <div className="flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-xl bg-accent/10 text-accent">
            <ShieldCheck className="size-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold">{t("mfa.title")}</h1>
            <p className="text-xs text-muted-foreground">{t("mfa.subtitle")}</p>
          </div>
        </div>

        {step.kind === "loading" && (
          <p className="mt-7 text-sm text-muted-foreground" role="status">
            {t("common.loading")}
          </p>
        )}

        {step.kind === "failed" && (
          <p
            className="mt-7 rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            role="alert"
          >
            {t("mfa.error.generic")}
          </p>
        )}

        {(step.kind === "challenge" || step.kind === "enroll") &&
          codes === null &&
          codesError === null && (
            <div className="mt-7 space-y-6">
              {recovery && step.kind === "challenge" && onRedeemRecoveryCode ? (
                <div className="space-y-4">
                  <p className="text-sm leading-6">{t("mfa.recovery.hint")}</p>
                  <RecoveryCodeForm
                    inputId={`${inputId}-recovery`}
                    onRedeem={onRedeemRecoveryCode}
                    onRedeemed={() => setRedeemed(true)}
                    onVerified={onVerified}
                  />
                  {!redeemed && (
                    <Button type="button" variant="link" onClick={() => setRecovery(false)}>
                      {t("mfa.recovery.back")}
                    </Button>
                  )}
                </div>
              ) : (
                <>
                  {step.kind === "enroll" ? (
                    <TotpEnrollmentDetails enrollment={step.enrollment} />
                  ) : (
                    <p className="text-sm leading-6">{t("mfa.verifiedHint")}</p>
                  )}
                  <TotpCodeForm inputId={inputId} submitLabel={t("mfa.submit")} onCode={onCode} />
                  {/*
                   * A recovery code belongs to a setup that already exists.
                   * While enrolling there is none, and the codes of the setup
                   * that was removed died with it, so the link would lead to a
                   * form whose every code is already invalid.
                   */}
                  {step.kind === "challenge" && onRedeemRecoveryCode && (
                    <Button type="button" variant="link" onClick={() => setRecovery(true)}>
                      {t("mfa.recovery.useLink")}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}

        {codesError && (
          <div className="mt-7 space-y-4">
            <p
              className="rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              role="alert"
            >
              {codesError}
            </p>
            <Button type="button" onClick={onVerified}>
              {t("mfa.recovery.continue")}
            </Button>
          </div>
        )}

        <Button type="button" variant="ghost" className="mt-5 w-full" onClick={onSignOut}>
          {t("mfa.signOut")}
        </Button>
      </section>

      {codes && (
        <RecoveryCodesDialog
          codes={codes}
          onSaved={() => {
            setCodes(null);
            onVerified();
          }}
        />
      )}
    </div>
  );
}
