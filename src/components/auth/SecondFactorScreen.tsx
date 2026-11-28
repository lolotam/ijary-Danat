import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  discardUnverifiedTotp,
  enrollTotp,
  listTotpFactors,
  verifyTotpCode,
  type TotpEnrollment,
} from "@/auth/mfa";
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
  /** يُستدعى بعد قبول الرمز وارتفاع الجلسة إلى `aal2`. */
  onVerified: () => void;
  /** يُنهي الجلسة لمن لا يستطيع إكمال الخطوة. */
  onSignOut: () => Promise<void>;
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
}: SecondFactorScreenProps) {
  const { t, dir } = useI18n();
  const started = useRef(false);
  const [step, setStep] = useState<Step>({ kind: "loading" });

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
    onVerified();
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

        {(step.kind === "challenge" || step.kind === "enroll") && (
          <div className="mt-7 space-y-6">
            {step.kind === "enroll" ? (
              <TotpEnrollmentDetails enrollment={step.enrollment} />
            ) : (
              <p className="text-sm leading-6">{t("mfa.verifiedHint")}</p>
            )}
            <TotpCodeForm inputId={inputId} submitLabel={t("mfa.submit")} onCode={onCode} />
          </div>
        )}

        <Button type="button" variant="ghost" className="mt-5 w-full" onClick={onSignOut}>
          {t("mfa.signOut")}
        </Button>
      </section>
    </div>
  );
}
