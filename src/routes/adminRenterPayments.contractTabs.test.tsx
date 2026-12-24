/**
 * @vitest-environment jsdom
 *
 * اختبار تراجعي لثبات تبويب «كل المدفوعات» وتحديث شعار العقد في صفحة تفاصيل المستأجر
 * (`admin.tenants.$id.index.tsx`) عند اختفاء العقد المختار مؤقتاً ثم عودته (PR B · السيناريو 6).
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RENTER_ID = "11111111-1111-4111-8111-111111111111";

type ContractFixture = {
  id: string;
  code: string;
  state: "active";
  start_date: string;
  end_date: string;
  monthly_amount: number;
};

type BrandFixture = {
  id: string;
  slug: string;
  name_ar: string;
  name_en: string;
  logoUrl: string | null;
  contractId: string | null;
};

const mocks = vi.hoisted(() => ({
  contracts: [] as ContractFixture[],
  brands: new Map<string, BrandFixture>(),
}));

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
    useParams: () => ({ id: RENTER_ID }),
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
  useTenant: () =>
    okQuery({
      id: RENTER_ID,
      code: "TEN-0001",
      name: "Renter Tabs",
      name_ar: "مستأجر التبويبات",
      name_en: "Renter Tabs",
      category: "commercial",
      lifecycle: "active",
      mobile: "+96550000001",
      whatsapp: null,
      email: null,
      nationality: "KW",
      preferred_language: "en",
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
vi.mock("@/hooks/useLinkedBrand", async () => {
  const actual =
    await vi.importActual<typeof import("@/hooks/useLinkedBrand")>("@/hooks/useLinkedBrand");
  return {
    ...actual,
    useBrandsForTenantContracts: () => okQuery(mocks.brands),
  };
});
vi.mock("@/hooks/useContracts", () => ({
  useContracts: () => okQuery({ items: mocks.contracts, count: mocks.contracts.length }),
  useContractUnits: () => okQuery([]),
  useConcessions: () => okQuery([]),
}));
vi.mock("@/hooks/useContractPayments", () => ({
  useContractPayments: () =>
    okQuery([
      {
        id: "cpay-1",
        code: "CPAY-1",
        amount: 100,
        currency: "KWD",
        method: "cash",
        payment_date: "2025-01-15",
        status: "confirmed",
      },
    ]),
}));
vi.mock("@/hooks/useInvoices", () => ({ useInvoices: () => okQuery({ items: [], count: 0 }) }));
vi.mock("@/hooks/useInvoiceDiscounts", () => ({ useInvoiceDiscounts: () => okQuery(new Map()) }));
vi.mock("@/hooks/usePaymentsSummary", () => ({
  usePaymentsSummary: () =>
    okQuery({
      full: { count: 1, total: 50 },
      partial: { count: 0, total: 0 },
      insurance: { count: 0, total: 0 },
      refunds: { count: 0, total: 0 },
      net: 50,
    }),
}));
vi.mock("@/hooks/usePayments", () => ({
  usePayments: () =>
    okQuery({
      items: [
        {
          id: "pay-1",
          code: "PAY-1",
          amount: 50,
          currency: "KWD",
          method: "cash",
          payment_date: "2025-02-01",
          status: "confirmed",
        },
      ],
      count: 1,
    }),
  useCreateManualPayment: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/components/admin/StoreLogoCard", () => ({
  StoreLogoCard: ({ brand }: { brand: BrandFixture | null }) => (
    <div data-testid="store-logo-marker">{brand?.name_en ?? "none"}</div>
  ),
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

const CONTRACT_1: ContractFixture = {
  id: "c-1",
  code: "CNT-1",
  state: "active",
  start_date: "2024-01-01",
  end_date: "2025-01-01",
  monthly_amount: 100,
};
const CONTRACT_2: ContractFixture = {
  id: "c-2",
  code: "CNT-2",
  state: "active",
  start_date: "2025-01-01",
  end_date: "2026-01-01",
  monthly_amount: 150,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب أو يعيد تصيير صفحة تفاصيل المستأجر بنفس شجرة الحالة الحالية. */
async function renderPage(): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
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

/** ينشّط تبويب Radix باستخدام `mousedown` مطابقاً لسلوك المتصفح. */
async function openTab(label: string): Promise<void> {
  const trigger = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!trigger) throw new Error(`Tab "${label}" not found`);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
}

/** يقرأ اسم العلامة الظاهر داخل مؤشّر شعار المتجر. */
function logoBrandName(): string {
  return container.querySelector('[data-testid="store-logo-marker"]')?.textContent?.trim() ?? "";
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.contracts = [CONTRACT_2, CONTRACT_1];
  mocks.brands = new Map([
    [
      CONTRACT_1.id,
      {
        id: "b-1",
        slug: "brand-one",
        name_ar: "العلامة الأولى",
        name_en: "Brand One",
        logoUrl: null,
        contractId: CONTRACT_1.id,
      },
    ],
    [
      CONTRACT_2.id,
      {
        id: "b-2",
        slug: "brand-two",
        name_ar: "العلامة الثانية",
        name_en: "Brand Two",
        logoUrl: null,
        contractId: CONTRACT_2.id,
      },
    ],
  ]);
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("TenantDetailPage contract tab preservation (scenario 6)", () => {
  it("keeps All payments open after the selected contract temporarily disappears and reappears", async () => {
    const allPaymentsLabel = dictionaries.en["tenants.allPayments"] ?? "All payments";

    await renderPage();
    await openTab("CNT-2");
    expect(logoBrandName()).toBe("Brand Two");

    await openTab(allPaymentsLabel);
    expect(container.textContent).toContain("PAY-1");
    expect(logoBrandName()).toBe("Brand Two");

    // اختفاء CNT-2 مؤقتاً يُبقي تبويب «كل المدفوعات» مفتوحاً ويعيد الشعار إلى CNT-1.
    mocks.contracts = [CONTRACT_1];
    await renderPage();
    expect(container.textContent).toContain("PAY-1");
    expect(container.textContent).not.toContain("CPAY-1");
    expect(logoBrandName()).toBe("Brand One");

    // عودة CNT-2 يجب ألا تقفز بالواجهة خارج تبويب «كل المدفوعات» المفتوح.
    mocks.contracts = [CONTRACT_2, CONTRACT_1];
    await renderPage();
    expect(container.textContent).toContain("PAY-1");
    expect(container.textContent).not.toContain("CPAY-1");
  });
});
