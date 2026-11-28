import { Link } from "@tanstack/react-router";
import { KeyRound, UserRound } from "lucide-react";
import type { ReactNode } from "react";

import {
  TwoFactorSettings,
  type RegenerateRecoveryCodes,
} from "@/components/account/TwoFactorSettings";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useI18n } from "@/i18n/provider";
import { accountInitials } from "@/lib/accountInitials";

export interface AccountPageProps {
  name: string;
  email: string | null;
  roleLabel: string;
  /**
   * اللوحة التي يعود إليها المستخدم بعد تغيير كلمة المرور، أو null إن لم يتوفر التغيير.
   *
   * The existing voluntary change lives on `/reset-password?change=self` and
   * only knows the company panel and the renter portal; the super admin host
   * has no such flow, so its page shows no password section.
   */
  passwordChangeNext: "/admin" | "/portal" | null;
  /** التحقق بخطوتين إلزامي لهذا الحساب (المشرف العام). */
  twoFactorMandatory: boolean;
  /** ينشئ رموز استعادة جديدة؛ يمرّره كل مضيف إلى الدالة الخاصة به. */
  regenerateRecoveryCodes: RegenerateRecoveryCodes;
  /** قسم كلمة مرور مخصّص يُعرض عندما يكون `passwordChangeNext` مساوياً `null`. */
  passwordSection?: ReactNode;
}

/**
 * صفحة «حسابي» المشتركة بين لوحة الشركة وبوابة المستأجر ولوحة المنصة.
 */
export function AccountPage({
  name,
  email,
  roleLabel,
  passwordChangeNext,
  twoFactorMandatory,
  regenerateRecoveryCodes,
  passwordSection,
}: AccountPageProps) {
  const { t } = useI18n();
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <header>
        <h1 className="text-2xl font-bold">{t("account.title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("account.subtitle")}</p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserRound className="size-5 text-accent" />
            {t("account.profile.title")}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex items-center gap-4">
          <div className="grid size-12 shrink-0 place-items-center rounded-full bg-accent/15 text-sm font-semibold text-accent">
            {accountInitials(name)}
          </div>
          <div className="min-w-0">
            <p className="truncate font-semibold">{name}</p>
            <p className="text-sm text-muted-foreground">{roleLabel}</p>
            {email && (
              <p className="truncate text-sm text-muted-foreground" dir="ltr">
                {email}
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      <TwoFactorSettings
        mandatory={twoFactorMandatory}
        regenerateRecoveryCodes={regenerateRecoveryCodes}
      />

      {passwordChangeNext ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <KeyRound className="size-5 text-accent" />
              {t("account.password.title")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm leading-6 text-muted-foreground">{t("account.password.hint")}</p>
            <Button asChild variant="outline">
              <Link to="/reset-password" search={{ change: "self", next: passwordChangeNext }}>
                {t("account.password.change")}
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        passwordSection
      )}
    </div>
  );
}
