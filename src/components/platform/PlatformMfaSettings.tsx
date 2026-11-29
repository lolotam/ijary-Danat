import { ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { PlatformMfaDisableDialog } from "@/components/platform/PlatformMfaDisableDialog";
import { PlatformMfaEnableDialog } from "@/components/platform/PlatformMfaEnableDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useI18n } from "@/i18n/provider";
import type {
  DisablePlatformMfaResult,
  EnablePlatformMfaResult,
  PlatformMfaStatus,
} from "@/platform/platformMfaSettingsFns";

export interface PlatformMfaSettingsProps {
  getStatus: () => Promise<PlatformMfaStatus>;
  disableMfa: (input: { keepFactor: boolean }) => Promise<DisablePlatformMfaResult>;
  enableMfa: (input: { mode: "restore" | "new" }) => Promise<EnablePlatformMfaResult>;
  challengeAndVerify: (code: string) => Promise<void>;
  onNavigateToMfa: () => void;
}

/**
 * قسم إدارة التحقق بخطوتين (TOTP) في صفحة إعدادات المشرف العام.
 */
export function PlatformMfaSettings({
  getStatus,
  disableMfa,
  enableMfa,
  challengeAndVerify,
  onNavigateToMfa,
}: PlatformMfaSettingsProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<PlatformMfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [enableOpen, setEnableOpen] = useState(false);

  /** يعيد قراءة حالة التحقق بخطوتين ووجود العامل المحفوظ من الخادم. */
  const loadStatus = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const next = await getStatus();
      setStatus(next);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [getStatus]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-lg">
            {status?.enabled ? (
              <ShieldCheck className="size-5 text-emerald-600" />
            ) : (
              <ShieldOff className="size-5 text-amber-600" />
            )}
            <span>{t("platform.settings.mfa.title")}</span>
          </CardTitle>
          <CardDescription>{t("platform.settings.mfa.description")}</CardDescription>
        </div>
        {!loading && !loadError && status && (
          <Badge variant={status.enabled ? "default" : "secondary"}>
            {status.enabled
              ? t("platform.settings.mfa.statusOn")
              : t("platform.settings.mfa.statusOff")}
          </Badge>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        {loading && (
          <p className="text-sm text-muted-foreground" role="status">
            {t("platform.settings.mfa.loading")}
          </p>
        )}

        {!loading && loadError && (
          <p
            className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            role="alert"
          >
            {t("platform.settings.mfa.loadError")}
          </p>
        )}

        {!loading && !loadError && status && (
          <>
            {!status.enabled && (
              <div
                className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300"
                role="alert"
              >
                <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                <p>{t("platform.settings.mfa.offWarning")}</p>
              </div>
            )}

            <div>
              {status.enabled ? (
                <Button type="button" variant="outline" onClick={() => setDisableOpen(true)}>
                  {t("platform.settings.mfa.turnOff")}
                </Button>
              ) : (
                <Button type="button" onClick={() => setEnableOpen(true)}>
                  {t("platform.settings.mfa.turnOn")}
                </Button>
              )}
            </div>

            <PlatformMfaDisableDialog
              open={disableOpen}
              onOpenChange={setDisableOpen}
              hasVerifiedFactor={status.hasVerifiedFactor}
              challengeAndVerify={challengeAndVerify}
              disableMfa={disableMfa}
              onSuccess={() => void loadStatus()}
            />

            <PlatformMfaEnableDialog
              open={enableOpen}
              hasVerifiedFactor={status.hasVerifiedFactor}
              onOpenChange={setEnableOpen}
              challengeAndVerify={challengeAndVerify}
              enableMfa={enableMfa}
              onSuccess={() => void loadStatus()}
              onNavigateToMfa={onNavigateToMfa}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}
