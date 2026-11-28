import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useAuth } from "@/auth/AuthProvider";
import { SecondFactorScreen } from "@/components/auth/SecondFactorScreen";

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
      onSignOut={async () => {
        await signOut();
        void navigate({ to: "/platform/login" });
      }}
    />
  );
}
