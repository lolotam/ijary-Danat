import { createFileRoute } from "@tanstack/react-router";

import { useAuth } from "@/auth/AuthProvider";
import { AccountPage } from "@/components/account/AccountPage";
import { regeneratePlatformMfaRecoveryCodes } from "@/platform/mfaRecoveryFns";
import { useI18n } from "@/i18n/provider";

export const Route = createFileRoute("/platform/account")({
  ssr: false,
  component: PlatformAccountPage,
});

/**
 * صفحة حساب المشرف العام: التحقق بخطوتين فيها إلزامي ولا يُوقف.
 *
 * The layout only renders this page for an `aal2` session, so the account
 * already owns a verified factor; should it lose that factor elsewhere, the
 * shared settings section offers the same enrolment the mandatory step does.
 */
function PlatformAccountPage() {
  const { user } = useAuth();
  const { t } = useI18n();
  return (
    <AccountPage
      name={user?.email ?? ""}
      email={user?.email ?? null}
      roleLabel={t("account.role.superAdmin")}
      passwordChangeNext={null}
      twoFactorMandatory
      regenerateRecoveryCodes={() => regeneratePlatformMfaRecoveryCodes()}
    />
  );
}
