/**
 * @vitest-environment jsdom
 *
 * اختبارات صفحة تفاصيل المستأجر لبطاقة إجمالي المدفوعات المؤكدة غير المعكوسة (PR B · FR-B1 وFR-B2).
 *
 * تتحقّق من أن البطاقة تقرأ `data.full.total` فقط من ملخص المستأجر، وتتجاهل بقية
 * السلال وصفحة القائمة، وتستبعد الدفعة المؤكدة المرتبطة بعكس، وتعرض التسميات المعتمدة.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import { formatKwd } from "@/lib/money";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type PaymentRowFixture = {
  id: string;
  company_id: string;
  tenant_id: string;
  code: string;
  amount: number;
  currency: string;
  method: "cash" | "knet";
  payment_date: string;
  created_at: string;
  status: "confirmed" | "pending" | "reversed";
  reference: string | null;
  reversed_by_payment_id: string | null;
  account_type: string | null;
  attachment_path: string | null;
  note: string | null;
  unit_id: string | null;
  created_by: string | null;
  payment_request_id: string | null;
  updated_at: string;
};

const RENTER_A = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  params: { id: "11111111-1111-4111-8111-111111111111" },
  summaryRefetch: vi.fn(),
  paymentsRefetch: vi.fn(),
  usePaymentsSummary: vi.fn(),
  usePayments: vi.fn(),
  summaryData: {
    full: { count: 1, total: 220 },
    partial: { count: 1, total: 55 },
    insurance: { count: 1, total: 333 },
    refunds: { count: 1, total: 44 },
    net: 176,
  },
  paymentsData: { items: [] as PaymentRowFixture[], count: 0 },
  contracts: [] as Record<string, unknown>[],
}));

/** يبني صف دفعة اختبارياً مع حقول العكس والحالة لتجربة القاعدة المالية. */
function makePayment(index: number, overrides: Partial<PaymentRowFixture> = {}): PaymentRowFixture {
  return {
    id: `pay-${String(index).padStart(4, "0")}`,
    company_id: "company-1",
    tenant_id: RENTER_A,
    code: `PAY-${String(index).padStart(6, "0")}`,
    amount: 1,
    currency: "KWD",
    method: "cash",
    payment_date: "2026-05-01",
    created_at: `2026-05-01T10:00:${String(index % 60).padStart(2, "0")}Z`,
    status: "confirmed",
    reference: null,
    reversed_by_payment_id: null,
    account_type: "rent",
    attachment_path: null,
    note: null,
    unit_id: null,
    created_by: null,
    payment_request_id: null,
    updated_at: "2026-05-01T10:00:00Z",
    ...overrides,
  };
}

/** يحسب إجمالي الدفعات المؤكدة غير المعكوسة مستقلاً عن استجابة الخادم. */
function expectedConfirmedUnreversedTotal(rows: PaymentRowFixture[]): number {
  return rows
    .filter((row) => row.status === "confirmed" && row.reversed_by_payment_id === null)
    .reduce((sum, row) => sum + row.amount, 0);
}

/** يبني نتيجة استعلام موحّدة ناجحة لبقية اعتمادات الصفحة. */
function okQuery<T>(data: T) {
  return {
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  };
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    ...options,
    useParams: () => mocks.params,
  }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
  useRouter: () => ({ invalidate: vi.fn(), navigate: vi.fn() }),
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    roles: ["admin"],
    isAdmin: true,
    isStaff: true,
    can: () => true,
    canAny: () => true,
    isLoading: false,
    isPending: false,
    error: null,
    retry: vi.fn(),
  }),
}));
vi.mock("@/hooks/useTenants", () => ({
  useTenant: (id: string) =>
    okQuery({
      id,
      code: "TEN-0001",
      name: "Renter A",
      name_ar: "مستأجر أ",
      name_en: "Renter A",
      category: "commercial",
      lifecycle: "active",
      mobile: "+96550000001",
      whatsapp: "+96550000001",
      email: "renter@example.test",
      nationality: "KW",
      preferred_language: "ar",
      commercial_name: null,
      commercial_name_ar: null,
      commercial_name_en: null,
      authorized_manager: null,
      authorized_manager_civil_id: null,
      owner_civil_id: null,
      commercial_address: null,
      tenant_portal_enabled: false,
    }),
  useSetTenantBlocked: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useCompany", () => ({ useCompany: () => okQuery({ id: "company-1" }) }));
vi.mock("@/hooks/useLinkedBrand", () => ({
  useBrandsForTenantContracts: () => okQuery(new Map()),
  brandForSelectedContract: () => null,
}));
vi.mock("@/hooks/useContracts", () => ({
  useContracts: () => okQuery({ items: mocks.contracts, count: mocks.contracts.length }),
  useContractUnits: () => okQuery([]),
  useConcessions: () => okQuery([]),
}));
vi.mock("@/hooks/useContractPayments", () => ({ useContractPayments: () => okQuery([]) }));
vi.mock("@/hooks/useInvoices", () => ({ useInvoices: () => okQuery({ items: [], count: 0 }) }));
vi.mock("@/hooks/useInvoiceDiscounts", () => ({ useInvoiceDiscounts: () => okQuery(new Map()) }));
vi.mock("@/hooks/usePaymentsSummary", () => ({
  usePaymentsSummary: (...args: unknown[]) => mocks.usePaymentsSummary(...args),
}));
vi.mock("@/hooks/usePayments", () => ({
  usePayments: (...args: unknown[]) => mocks.usePayments(...args),
  useCreateManualPayment: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/components/admin/SendManualMessageDialog", () => ({
  SendManualMessageDialog: () => null,
}));
vi.mock("@/components/admin/tenants/TenantFormDialog", () => ({ TenantFormDialog: () => null }));
vi.mock("@/components/admin/TenantDocumentsManager", () => ({
  TenantDocumentsManager: () => null,
}));
vi.mock("@/components/admin/PaymentSidePanels", () => ({ PartialPaymentsPanel: () => null }));
vi.mock("@/components/admin/tenant-detail/ContractPortalVisibilityCard", () => ({
  ContractPortalVisibilityCard: () => null,
}));
vi.mock("@/components/admin/whatsapp/WhatsAppChatLink", () => ({ WhatsAppChatLink: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/exportAudit", () => ({ auditPrint: vi.fn() }));

const { Route } = await import("@/routes/admin.tenants.$id.index");
const TenantDetailPage = (Route as unknown as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;

/** يركّب صفحة المستأجر باللغة المطلوبة وبالمعرّف المحدّد. */
async function mountPage(locale: "ar" | "en" = "ar"): Promise<void> {
  mocks.params = { id: RENTER_A };
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <TenantDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
}

/** يجد بطاقة إجمالي المدفوعات داخل شبكة البطاقات العلوية بناءً على عنوانها. */
function findPaidTotalCard(locale: "ar" | "en" = "ar"): HTMLElement {
  const expectedTitle = dictionaries[locale]["tenants.paidTotal"];
  const legacyTitle = locale === "ar" ? "إجمالي المدفوع" : "Total paid";
  const heading = [...container.querySelectorAll("h3")].find((el) => {
    const text = el.textContent?.trim();
    return text === expectedTitle || text === legacyTitle;
  });
  const card = heading?.parentElement?.parentElement;
  if (!card) throw new Error(`Paid total card not found for locale "${locale}"`);
  return card;
}

/** ينشّط تبويب Radix باستخدام `mousedown` لأن المكوّن لا يتبدّل عبر `click`. */
async function openTab(label: string): Promise<void> {
  const trigger = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!trigger) throw new Error(`Tab "${label}" not found`);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
}

beforeEach(() => {
  mocks.summaryRefetch.mockReset().mockResolvedValue(undefined);
  mocks.paymentsRefetch.mockReset().mockResolvedValue(undefined);
  mocks.contracts = [];
  mocks.summaryData = {
    full: { count: 1, total: 220 },
    partial: { count: 1, total: 55 },
    insurance: { count: 1, total: 333 },
    refunds: { count: 1, total: 44 },
    net: 176,
  };
  mocks.paymentsData = { items: [], count: 0 };
  mocks.usePaymentsSummary.mockReset().mockImplementation(() => ({
    ...okQuery(mocks.summaryData),
    refetch: mocks.summaryRefetch,
  }));
  mocks.usePayments.mockReset().mockImplementation(() => ({
    ...okQuery(mocks.paymentsData),
    refetch: mocks.paymentsRefetch,
  }));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("Renter detail paid-total card (FR-B1, FR-B2)", () => {
  it("shows only data.full.total from the Renter-scoped summary and ignores other buckets and the list sum", async () => {
    mocks.paymentsData = { items: [makePayment(1, { amount: 99, status: "confirmed" })], count: 1 };

    await mountPage("en");

    expect(mocks.usePaymentsSummary).toHaveBeenCalledWith({ tenantId: RENTER_A }, true);
    const card = findPaidTotalCard("en");
    expect(card.textContent).toContain(formatKwd(220, "en"));
    for (const wrong of [99, 55, 333, 44, 176]) {
      expect(card.textContent).not.toContain(formatKwd(wrong, "en"));
    }
  });

  it("shows the full 220 KWD across 160 payments even when the list page contains only the first 100 rows", async () => {
    const ledger: PaymentRowFixture[] = [
      ...Array.from({ length: 100 }, (_, i) => makePayment(i + 1, { amount: 1 })),
      ...Array.from({ length: 60 }, (_, i) => makePayment(101 + i, { amount: 2 })),
    ];
    const oracleTotal = expectedConfirmedUnreversedTotal(ledger);
    mocks.summaryData = {
      full: { count: 160, total: oracleTotal },
      partial: { count: 0, total: 15 },
      insurance: { count: 0, total: 400 },
      refunds: { count: 0, total: 30 },
      net: oracleTotal - 30,
    };
    mocks.paymentsData = { items: ledger.slice(0, 100), count: 160 };

    await mountPage("en");

    const card = findPaidTotalCard("en");
    expect(card.textContent).toContain(formatKwd(oracleTotal, "en"));
    expect(card.textContent).not.toContain(formatKwd(100, "en"));
  });

  it("excludes a confirmed row linked to a reversal, normal reversals, pending rows and separate buckets (scenario 2)", async () => {
    const ledger: PaymentRowFixture[] = [
      makePayment(1, { amount: 12, status: "confirmed", reversed_by_payment_id: "pay-0002" }),
      makePayment(2, { amount: 12, status: "reversed" }),
      makePayment(3, { amount: 8, status: "confirmed", reversed_by_payment_id: null }),
      makePayment(4, { amount: 50, status: "reversed", reversed_by_payment_id: "pay-0005" }),
      makePayment(5, { amount: 50, status: "reversed" }),
      makePayment(6, { amount: 25, status: "pending" }),
    ];
    const oracleTotal = expectedConfirmedUnreversedTotal(ledger);
    mocks.summaryData = {
      full: { count: 1, total: oracleTotal },
      partial: { count: 1, total: 17 },
      insurance: { count: 1, total: 500 },
      refunds: { count: 1, total: 3 },
      net: 5,
    };
    mocks.paymentsData = { items: ledger, count: ledger.length };

    await mountPage("en");

    const card = findPaidTotalCard("en");
    expect(card.textContent).toContain(formatKwd(oracleTotal, "en"));
    expect(card.textContent).not.toContain(formatKwd(20, "en"));
    await openTab(dictionaries.en["tenants.allPayments"] ?? "All payments");
    expect(container.textContent).toContain("PAY-000001");
    expect(container.textContent).toContain("PAY-000004");
  });

  it.each([
    {
      locale: "ar" as const,
      expectedCard: "إجمالي الدفعات المؤكدة غير المعكوسة",
      expectedTab: "كل المدفوعات",
      expectedRetry: "إعادة المحاولة",
    },
    {
      locale: "en" as const,
      expectedCard: "Total confirmed, unreversed payments",
      expectedTab: "All payments",
      expectedRetry: "Retry",
    },
  ])(
    "exposes exact bilingual labels in $locale from the real locale files",
    async ({ locale, expectedCard, expectedTab, expectedRetry }) => {
      expect(dictionaries[locale]["tenants.paidTotal"]).toBe(expectedCard);
      expect(dictionaries[locale]["tenants.allPayments"]).toBe(expectedTab);
      expect(dictionaries[locale]["common.retry"]).toBe(expectedRetry);

      await mountPage(locale);

      expect(container.textContent).toContain(expectedCard);
      expect(container.textContent).toContain(expectedTab);
    },
  );

  it("keeps the card total unchanged when switching contract tabs", async () => {
    mocks.contracts = [
      {
        id: "c-1",
        code: "CNT-1",
        state: "active",
        start_date: "2024-01-01",
        end_date: "2025-01-01",
        monthly_amount: 100,
      },
      {
        id: "c-2",
        code: "CNT-2",
        state: "active",
        start_date: "2025-01-01",
        end_date: "2026-01-01",
        monthly_amount: 200,
      },
    ];

    await mountPage("en");
    await openTab("CNT-2");

    expect(findPaidTotalCard("en").textContent).toContain(formatKwd(220, "en"));
  });
});
