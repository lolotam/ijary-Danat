import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { challengeAndVerifyCurrentTotp } from "@/auth/mfa";
import { PlatformMfaSettings } from "@/components/platform/PlatformMfaSettings";
import { useI18n } from "@/i18n/provider";
import {
  disablePlatformMfa,
  enablePlatformMfa,
  getPlatformMfaStatus,
} from "@/platform/platformMfaSettingsFns";

export const Route = createFileRoute("/platform/settings")({
  ssr: false,
  component: PlatformSettingsPage,
});

/**
 * صفحة إعدادات المشرف العام: تعرض إعدادات الأمان والتحقق بخطوتين.
 */
export function PlatformSettingsPage() {
  const { t } = useI18n();
  const navigate = useNavigate();

  // Stable references: an inline lambda would change on every render and make
  // the settings section refetch the status each time.
  const getStatus = useCallback(() => getPlatformMfaStatus(), []);
  const disableMfa = useCallback(
    (data: { keepFactor: boolean }) => disablePlatformMfa({ data }),
    [],
  );
  const enableMfa = useCallback(
    (data: { mode: "restore" | "new" }) => enablePlatformMfa({ data }),
    [],
  );
  const onNavigateToMfa = useCallback(() => void navigate({ to: "/platform/mfa" }), [navigate]);

  return (
    <section className="mx-auto max-w-3xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t("platform.settings.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("platform.settings.subtitle")}</p>
      </header>

      <PlatformMfaSettings
        getStatus={getStatus}
        disableMfa={disableMfa}
        enableMfa={enableMfa}
        challengeAndVerify={challengeAndVerifyCurrentTotp}
        onNavigateToMfa={onNavigateToMfa}
      />
    </section>
  );
}
