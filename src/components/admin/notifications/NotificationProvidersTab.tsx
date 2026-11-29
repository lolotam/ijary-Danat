import type { Dispatch, SetStateAction } from "react";
import { toast } from "sonner";

import { ProviderConfigCard } from "@/components/admin/ProviderConfigCard";
import { useIntegrationVisibility } from "@/hooks/useIntegrationVisibility";
import type { useProviderConfigs, useUpdateProviderConfig } from "@/hooks/useProviderConfigs";
import { useI18n } from "@/i18n/provider";
import { integrationKeyForProviderConfig } from "@/lib/integrationCatalog";
import { providerChannel } from "@/lib/providers/providerChannel";

/**
 * تبويب مزوّدي الواتساب مع بطاقة إعداد لكل مزوّد.
 *
 * Email sending (`resend` / `smtp` / `platform`) is configured exclusively in
 * `CompanyEmailSettingsCard`, so this list renders WhatsApp providers only.
 * The queries, mutations and unsaved drafts stay owned by the page and arrive
 * as props so drafts survive tab switches.
 */
export function NotificationProvidersTab({
  providers,
  updateProvider,
  providerDrafts,
  setProviderDrafts,
}: {
  providers: ReturnType<typeof useProviderConfigs>;
  updateProvider: ReturnType<typeof useUpdateProviderConfig>;
  providerDrafts: Record<string, Record<string, string>>;
  setProviderDrafts: Dispatch<SetStateAction<Record<string, Record<string, string>>>>;
}) {
  const { t } = useI18n();
  const { isVisible } = useIntegrationVisibility();
  const whatsappConfigs = (providers.data ?? []).filter(
    (provider) =>
      providerChannel(provider.provider) === "whatsapp" &&
      isVisible(integrationKeyForProviderConfig(provider.provider)),
  );

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium text-muted-foreground">
        {t("providers.channelWhatsapp")}
      </h3>
      <div className="grid gap-4 lg:grid-cols-2">
        {whatsappConfigs.map((provider) => (
          <ProviderConfigCard
            key={provider.id}
            provider={provider.provider}
            config={provider.config}
            isEnabled={provider.is_enabled}
            fromEmail={provider.from_email}
            saving={updateProvider.isPending}
            draft={providerDrafts[provider.id]}
            onDraftChange={(next) =>
              setProviderDrafts((current) => ({ ...current, [provider.id]: next }))
            }
            onToggle={(checked) =>
              updateProvider.mutate(
                { id: provider.id, updates: { is_enabled: checked } },
                {
                  onError: (error) => toast.error(error.message),
                  onSuccess: () => {
                    if (!checked) return;
                    toast.message(t("providers.exclusiveWhatsapp"));
                    void providers.refetch();
                  },
                },
              )
            }
            onSave={({ email_logo_url: _ignored, ...updates }) => {
              updateProvider.mutate(
                { id: provider.id, updates },
                {
                  onError: (error) => toast.error(error.message),
                  onSuccess: () => toast.success(t("common.saved")),
                },
              );
            }}
          />
        ))}
      </div>
    </div>
  );
}
