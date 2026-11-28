import { createFileRoute, Navigate } from "@tanstack/react-router";

import { useAuth } from "@/auth/AuthProvider";
import { AccountPage } from "@/components/account/AccountPage";
import { regenerateMfaRecoveryCodes } from "@/fns/mfaRecoveryCodes";
import { usePortalIdentity } from "@/hooks/usePortalData";
import { useI18n } from "@/i18n/provider";
import { tenantDisplayName } from "@/lib/tenantDisplayName";

export const Route = createFileRoute("/portal/account")({
  ssr: false,
  component: PortalAccountPage,
});

/**
 * صفحة حساب المستأجر داخل البوابة: بياناته والتحقق بخطوتين وكلمة المرور.
 *
 * A staff member previewing a renter's portal is signed in as themselves, so
 * "my account" for them is the company panel's page, not the renter's.
 */
function PortalAccountPage() {
  const { user } = useAuth();
  const { locale, t } = useI18n();
  const identity = usePortalIdentity();

  if (identity.data?.isStaff) return <Navigate to="/admin/account" />;

  const tenant = identity.data?.tenant;
  return (
    <AccountPage
      name={tenant ? tenantDisplayName(tenant, locale) : (user?.email ?? "")}
      email={user?.email ?? null}
      roleLabel={t("roles.tenant")}
      passwordChangeNext="/portal"
      twoFactorMandatory={false}
      regenerateRecoveryCodes={() => regenerateMfaRecoveryCodes()}
    />
  );
}
