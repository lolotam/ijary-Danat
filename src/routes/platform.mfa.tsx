import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useAuth } from "@/auth/AuthProvider";
import { SecondFactorScreen } from "@/components/auth/SecondFactorScreen";
import {
  redeemPlatformMfaRecoveryCode,
  regeneratePlatformMfaRecoveryCodes,
} from "@/platform/mfaRecoveryFns";

export const Route = createFileRoute("/platform/mfa")({
  ssr: false,
  component: PlatformMfaPage,
});

/**
 * شاشة إجبار العامل الثاني لمشرفي المنصة.
 *
 * A verified TOTP factor is challenged; an unverified leftover is removed and
 * replaced with a fresh enrollment. No platform child route renders above this
 * screen, so an admin without a second factor cannot reach company data.
 *
 * A redeemed recovery code removes every factor, so `onVerified` returns to
 * the layout gate: it sees `aal1` and sends the screen back here, where the
 * missing verified factor starts enrolment again.
 *
 * A fresh enrolment also mints recovery codes. The super admin's factor is
 * mandatory while `mfa_enabled` is true, so the account would otherwise have
 * no way back in if the phone is lost — and the codes are issued only once,
 * which is why the screen waits for the confirmation before it opens the panel.
 */
export function PlatformMfaPage() {
  const { user, loading, signOut } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!loading && !user) void navigate({ to: "/platform/login" });
  }, [loading, navigate, user]);

  if (loading || !user) return null;

  return (
    <SecondFactorScreen
      inputId="platform-mfa-code"
      enrollWhenMissing
      onVerified={() => void navigate({ to: "/platform" })}
      onRedeemRecoveryCode={(code) => redeemPlatformMfaRecoveryCode({ data: { code } })}
      regenerateRecoveryCodes={() => regeneratePlatformMfaRecoveryCodes()}
      onSignOut={async () => {
        await signOut();
        void navigate({ to: "/platform/login" });
      }}
    />
  );
}
