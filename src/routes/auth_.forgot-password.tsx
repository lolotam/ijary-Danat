import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";

import { ForgotPasswordFlow } from "@/components/auth/ForgotPasswordFlow";
import { ForgotPasswordShell } from "@/components/auth/ForgotPasswordShell";
import {
  confirmPasswordResetCode,
  sendPasswordResetCode,
  startPasswordResetCode,
} from "@/fns/passwordResetCode";
import { brandNameFor, brandStyleFor, getPublicBranding } from "@/fns/publicBranding";
import { useI18n } from "@/i18n/provider";

export const Route = createFileRoute("/auth_/forgot-password")({
  ssr: false,
  // Branding comes from the host's company on the server, like the sign-in page.
  loader: async () => ({ branding: await getPublicBranding() }),
  component: StaffForgotPasswordPage,
});

/**
 * صفحة استعادة كلمة مرور موظفي الشركة برمز، على مضيف الشركة.
 */
function StaffForgotPasswordPage() {
  const { locale } = useI18n();
  const { branding } = Route.useLoaderData();
  const start = useServerFn(startPasswordResetCode);
  const send = useServerFn(sendPasswordResetCode);
  const confirm = useServerFn(confirmPasswordResetCode);

  return (
    <ForgotPasswordShell brandName={brandNameFor(branding, locale)} style={brandStyleFor(branding)}>
      <ForgotPasswordFlow
        identifierKind="any"
        api={{
          start: (identifier) => start({ data: { identifier, audience: "staff" } }),
          send: (requestId, channel) => send({ data: { requestId, channel } }),
          confirm: (requestId, code, newPassword) =>
            confirm({ data: { requestId, code, newPassword } }),
        }}
        renderSignInLink={(label) => (
          <Link to="/auth" className="text-center text-sm text-muted-foreground underline">
            {label}
          </Link>
        )}
      />
    </ForgotPasswordShell>
  );
}
