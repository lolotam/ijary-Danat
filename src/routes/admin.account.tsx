import { createFileRoute } from "@tanstack/react-router";

import { useAuth } from "@/auth/AuthProvider";
import { AccountPage } from "@/components/account/AccountPage";
import { regenerateMfaRecoveryCodes } from "@/fns/mfaRecoveryCodes";
import { usePermissions } from "@/hooks/usePermissions";
import { useI18n } from "@/i18n/provider";
import { primaryStaffRole } from "@/lib/primaryStaffRole";

export const Route = createFileRoute("/admin/account")({
  ssr: false,
  component: AdminAccountPage,
});

/**
 * صفحة حساب الموظف داخل لوحة الشركة: البيانات والتحقق بخطوتين وكلمة المرور.
 */
function AdminAccountPage() {
  const { user } = useAuth();
  const { roles } = usePermissions();
  const { t } = useI18n();
  const role = primaryStaffRole(roles);
  return (
    <AccountPage
      name={user?.user_metadata?.username ?? user?.email ?? ""}
      email={user?.email ?? null}
      roleLabel={role ? t(`roles.${role}`) : ""}
      passwordChangeNext="/admin"
      twoFactorMandatory={false}
      regenerateRecoveryCodes={() => regenerateMfaRecoveryCodes()}
    />
  );
}
