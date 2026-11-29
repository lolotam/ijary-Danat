import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";

import { ForgotPasswordFlow } from "@/components/auth/ForgotPasswordFlow";
import { ForgotPasswordShell } from "@/components/auth/ForgotPasswordShell";
import { useI18n } from "@/i18n/provider";
import {
  confirmPlatformPasswordReset,
  sendPlatformPasswordReset,
  startPlatformPasswordReset,
} from "@/platform/platformPasswordResetFns";

export const Route = createFileRoute("/platform/forgot-password")({
  ssr: false,
  component: PlatformForgotPasswordPage,
});

/**
 * صفحة استعادة كلمة مرور مشرف المنصة برمز على البريد، دون جلسة (D15).
 */
function PlatformForgotPasswordPage() {
  const { t } = useI18n();
  const start = useServerFn(startPlatformPasswordReset);
  const send = useServerFn(sendPlatformPasswordReset);
  const confirm = useServerFn(confirmPlatformPasswordReset);

  return (
    <ForgotPasswordShell brandName={t("platform.title")}>
      <ForgotPasswordFlow
        identifierKind="email"
        api={{
          start: (email) => start({ data: { email } }),
          send: (requestId) => send({ data: { requestId } }),
          confirm: (requestId, code, newPassword) =>
            confirm({ data: { requestId, code, newPassword } }),
        }}
        renderSignInLink={(label) => (
          <Link
            to="/platform/login"
            className="text-center text-sm text-muted-foreground underline"
          >
            {label}
          </Link>
        )}
      />
    </ForgotPasswordShell>
  );
}
