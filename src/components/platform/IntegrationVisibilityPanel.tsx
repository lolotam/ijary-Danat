import { useEffect, useState } from "react";
import {
  AtSign,
  CreditCard,
  Mail,
  MessageCircle,
  MessageSquare,
  QrCode,
  Send,
  Server,
  type LucideIcon,
} from "lucide-react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/provider";
import {
  INTEGRATION_CATALOG,
  INTEGRATION_GROUPS,
  type IntegrationKey,
} from "@/lib/integrationCatalog";
import type { PlatformIntegrationStatus } from "@/platform/integrations";
import {
  fetchPlatformIntegrations,
  setPlatformIntegrationVisibility,
} from "@/platform/integrationsFns";

const ICONS_BY_NAME: Record<string, LucideIcon> = {
  AtSign,
  CreditCard,
  Mail,
  MessageCircle,
  MessageSquare,
  QrCode,
  Send,
  Server,
};

interface PendingHide {
  key: IntegrationKey;
  companyCount: number;
}

/**
 * لوحة التحكم في إظهار وإخفاء التكاملات على مستوى المنصة بالكامل.
 *
 * Hiding an integration opens a confirmation dialog warning that it will
 * disappear from every company account without deleting stored settings.
 */
export function IntegrationVisibilityPanel() {
  const { t } = useI18n();
  const [rows, setRows] = useState<PlatformIntegrationStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingHide, setPendingHide] = useState<PendingHide | null>(null);

  useEffect(() => {
    let mounted = true;
    fetchPlatformIntegrations()
      .then((loaded) => {
        if (!mounted) return;
        setRows(loaded);
        setLoadError(null);
      })
      .catch(() => {
        if (mounted) setLoadError(t("integrationVisibility.loadError"));
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [t]);

  /** ينفّذ تحديث حالة الإظهار على الخادم ويحدّث الحالة المحلية. */
  async function applyVisibility(key: IntegrationKey, visible: boolean) {
    setBusy(true);
    setSaveError(null);
    setSaved(false);
    try {
      const updated = await setPlatformIntegrationVisibility({ key, visible });
      setRows((current) =>
        current.map((row) =>
          row.key === updated.key ? { ...updated, company_count: row.company_count } : row,
        ),
      );
      setSaved(true);
      setPendingHide(null);
    } catch {
      setSaveError(t("integrationVisibility.saveError"));
    } finally {
      setBusy(false);
    }
  }

  /** يتعامل مع نقر مفتاح الإظهار: يفتح التأكيد عند الإخفاء أو يظهر فوراً. */
  function handleToggle(row: PlatformIntegrationStatus, nextVisible: boolean) {
    setSaveError(null);
    setSaved(false);
    if (!nextVisible) {
      setPendingHide({ key: row.key, companyCount: row.company_count });
      return;
    }
    void applyVisibility(row.key, true);
  }

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t("integrationVisibility.panelTitle")}</h2>
        <p className="text-sm text-muted-foreground">
          {t("integrationVisibility.panelDescription")}
        </p>
      </div>

      {loadError ? (
        <p className="text-sm text-destructive" role="alert">
          {loadError}
        </p>
      ) : null}

      {loading ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}

      {!loading && !loadError ? (
        <div className="space-y-5">
          {INTEGRATION_GROUPS.map((group) => {
            const groupRows = rows.filter((row) => INTEGRATION_CATALOG[row.key].group === group);
            if (groupRows.length === 0) return null;
            return (
              <div key={group} className="space-y-2">
                <h3 className="text-sm font-medium text-muted-foreground">
                  {t(`integrationVisibility.groups.${group}`)}
                </h3>
                <div className="space-y-2">
                  {groupRows.map((row) => {
                    const meta = INTEGRATION_CATALOG[row.key];
                    const Icon = ICONS_BY_NAME[meta.iconName] ?? Server;
                    return (
                      <div
                        key={row.key}
                        className="flex items-center justify-between gap-4 rounded-lg border p-3"
                      >
                        <div className="flex items-start gap-3">
                          <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <Label htmlFor={`platform-integration-${row.key}`}>
                                {t(meta.labelKey)}
                              </Label>
                              <Badge variant={row.visible ? "default" : "secondary"}>
                                {row.visible
                                  ? t("integrationVisibility.status.visible")
                                  : t("integrationVisibility.status.hidden")}
                              </Badge>
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {t("integrationVisibility.usedBy").replace(
                                "{count}",
                                String(row.company_count),
                              )}
                            </p>
                          </div>
                        </div>
                        <Switch
                          id={`platform-integration-${row.key}`}
                          aria-label={`${t("integrationVisibility.switchAria")} ${t(meta.labelKey)}`}
                          checked={row.visible}
                          disabled={busy}
                          onCheckedChange={(checked) => handleToggle(row, checked)}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {saveError ? (
        <p className="text-sm text-destructive" role="alert">
          {saveError}
        </p>
      ) : null}

      {saved ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t("integrationVisibility.saved")}
        </p>
      ) : null}

      <AlertDialog
        open={pendingHide !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPendingHide(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("integrationVisibility.confirmHideTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("integrationVisibility.confirmHideBody").replace(
                "{count}",
                String(pendingHide?.companyCount ?? 0),
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline" disabled={busy}>
                {t("common.cancel")}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              onClick={() => {
                if (pendingHide) void applyVisibility(pendingHide.key, false);
              }}
              disabled={busy}
            >
              {busy ? t("common.loading") : t("integrationVisibility.confirmAction")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
