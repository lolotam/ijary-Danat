import type { UseQueryResult } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import type { PaymentsSummary } from "@/hooks/usePaymentsSummary";
import { useI18n } from "@/i18n/provider";
import { formatKwd } from "@/lib/money";

/**
 * يعرض جسم بطاقة إجمالي المدفوعات المؤكدة غير المعكوسة حسب الصلاحية وحالة الملخص.
 *
 * The figure comes only from the Renter-scoped summary. A user without payment
 * access sees zero, and a failed refresh hides any cached figure instead of
 * leaving a stale total on screen.
 */
export function RenterPaidTotalCard({
  summary,
  canReadPayments,
}: {
  summary: UseQueryResult<PaymentsSummary>;
  canReadPayments: boolean;
}) {
  const { t, locale } = useI18n();

  /**
   * يعيد تحميل ملخص مدفوعات المستأجر بعد فشل قراءته؛ إعادة القراءة لا تغيّر أي بيانات مالية.
   */
  function retrySummary() {
    void summary.refetch();
  }

  if (!canReadPayments) {
    return <p className="text-2xl font-semibold">{formatKwd(0, locale)}</p>;
  }
  if (summary.isError) {
    return (
      <div className="space-y-2">
        <p className="text-base text-destructive">{t("common.error")}</p>
        <Button variant="outline" size="sm" onClick={retrySummary}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (!summary.isSuccess) {
    return <p className="text-2xl font-semibold text-muted-foreground">{t("common.loading")}</p>;
  }
  return <p className="text-2xl font-semibold">{formatKwd(summary.data.full.total, locale)}</p>;
}
