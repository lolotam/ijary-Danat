import { createFileRoute } from "@tanstack/react-router";

import { PlatformEmailPanel } from "@/components/platform/PlatformEmailPanel";
import { useI18n } from "@/i18n/provider";

export const Route = createFileRoute("/platform/email")({
  ssr: false,
  component: PlatformEmailPage,
});

/**
 * صفحة إعدادات بريد المنصة للمشرف العام (للقراءة فقط مع إرسال اختباري مدقّق).
 */
export function PlatformEmailPage() {
  const { t } = useI18n();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t("platformEmail.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("platformEmail.subtitle")}</p>
      </header>

      <PlatformEmailPanel />
    </section>
  );
}
