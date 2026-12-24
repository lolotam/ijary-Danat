/**
 * @vitest-environment jsdom
 *
 * اختبارات التحميل والفشل وإعادة المحاولة والعزل في صفحة تفاصيل المستأجر (PR B · FR-B2 وFR-X1 وFR-X2).
 *
 * تثبت التمييز بين التحميل والصفر الحقيقي والخطأ، وعدم عرض رقم قديم بعد فشل تحديث،
 * واستقلال البطاقة عن القائمة، وعدم عرض استجابة متأخرة لمستأجر سابق.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import { formatKwd } from "@/lib/money";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RENTER_A = "11111111-1111-4111-8111-111111111111";
const RENTER_B = "22222222-2222-4222-8222-222222222222";
const RENTER_FOREIGN = "99999999-9999-4999-8999-999999999999";

type SummaryShape = {
  full: { count: number; total: number };
  partial: { count: number; total: number };
  insurance: { count: number; total: number };
  refunds: { count: number; total: number };
  net: number;
};

const mocks = vi.hoisted(() => ({
  params: { id: "11111111-1111-4111-8111-111111111111" },
  summaryRefetch: vi.fn(),
  paymentsRefetch: vi.fn(),
  setBlockedMutate: vi.fn(),
  createPaymentMutate: vi.fn(),
  usePaymentsSummary: vi.fn(),
  usePayments: vi.fn(),
  useRealSummary: false,
  rpc: vi.fn(),
  summaryState: {
    data: undefined as SummaryShape | undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null as Error | null,
  },
  paymentsState: {
    data: { items: [] as Record<string, unknown>[], count: 0 },
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null as Error | null,
  },
  tenantById: new Map<string, Record<string, unknown>>(),
}));

/** يبني صف مستأجر اختبارياً مضغوطاً. */
function makeTenant(id: string, name: string) {
  return {
    id,
    code: `TEN-${id.slice(0, 4)}`,
    name,
    name_ar: name,
    name_en: name,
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
  };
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
    error: null,
    retry: vi.fn(),
  }),
}));
vi.mock("@/hooks/useTenants", () => ({
  useTenant: (id: string) => okQuery(mocks.tenantById.get(id) ?? null),
  useSetTenantBlocked: () => ({ mutate: mocks.setBlockedMutate, isPending: false }),
}));
vi.mock("@/hooks/useCompany", () => ({ useCompany: () => okQuery({ id: "company-1" }) }));
vi.mock("@/hooks/useLinkedBrand", () => ({
  useBrandsForTenantContracts: () => okQuery(new Map()),
  brandForSelectedContract: () => null,
}));
vi.mock("@/hooks/useContracts", () => ({
  useContracts: () => okQuery({ items: [], count: 0 }),
  useContractUnits: () => okQuery([]),
  useConcessions: () => okQuery([]),
}));
vi.mock("@/hooks/useContractPayments", () => ({ useContractPayments: () => okQuery([]) }));
vi.mock("@/hooks/useInvoices", () => ({ useInvoices: () => okQuery({ items: [], count: 0 }) }));
vi.mock("@/hooks/useInvoiceDiscounts", () => ({ useInvoiceDiscounts: () => okQuery(new Map()) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (...args: unknown[]) => mocks.rpc(...args),
  },
}));
vi.mock("@/hooks/usePaymentsSummary", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/usePaymentsSummary")>(
    "@/hooks/usePaymentsSummary",
  );
  return {
    usePaymentsSummary: (
      params?: { method?: string; search?: string; status?: string; tenantId?: string },
      enabled?: boolean,
    ) =>
      mocks.useRealSummary
        ? actual.usePaymentsSummary(params, enabled)
        : mocks.usePaymentsSummary(params, enabled),
  };
});
vi.mock("@/hooks/usePayments", () => ({
  usePayments: (...args: unknown[]) => mocks.usePayments(...args),
  useCreateManualPayment: () => ({ mutate: mocks.createPaymentMutate, isPending: false }),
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
let queryClient: QueryClient;

/** ينشئ وعداً مؤجّلاً للتحكّم في توقيت وصول استجابة ملخّص المدفوعات المتأخرة. */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** يركّب صفحة المستأجر بالمعرّف المطلوب. */
async function mountPage(tenantId: string): Promise<void> {
  mocks.params = { id: tenantId };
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

/** يجد بطاقة إجمالي المدفوعات بناءً على عنوانها. */
function findPaidTotalCard(): HTMLElement {
  const expectedTitle = dictionaries.en["tenants.paidTotal"];
  const heading = [...container.querySelectorAll("h3")].find((el) => {
    const text = el.textContent?.trim();
    return text === expectedTitle || text === "Total paid";
  });
  const card = heading?.parentElement?.parentElement;
  if (!card) throw new Error("Paid total card not found");
  return card;
}

/** يجد زر إعادة المحاولة داخل النطاق المحدّد. */
function findRetryButton(scope: ParentNode): HTMLButtonElement | null {
  const label = dictionaries.en["common.retry"] ?? "Retry";
  return (
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === label,
    ) ?? null
  );
}

/** ينشّط تبويب Radix باستخدام `mousedown`. */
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
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.useRealSummary = false;
  mocks.rpc.mockReset();
  mocks.summaryRefetch.mockReset().mockResolvedValue(undefined);
  mocks.paymentsRefetch.mockReset().mockResolvedValue(undefined);
  mocks.setBlockedMutate.mockReset();
  mocks.createPaymentMutate.mockReset();
  mocks.tenantById = new Map([
    [RENTER_A, makeTenant(RENTER_A, "Renter A")],
    [RENTER_B, makeTenant(RENTER_B, "Renter B")],
  ]);
  mocks.summaryState = {
    data: {
      full: { count: 1, total: 220 },
      partial: { count: 0, total: 0 },
      insurance: { count: 0, total: 0 },
      refunds: { count: 0, total: 0 },
      net: 220,
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
  };
  mocks.paymentsState = {
    data: { items: [], count: 0 },
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
  };
  mocks.usePaymentsSummary.mockReset().mockImplementation(() => ({
    ...mocks.summaryState,
    refetch: mocks.summaryRefetch,
  }));
  mocks.usePayments.mockReset().mockImplementation(() => ({
    ...mocks.paymentsState,
    refetch: mocks.paymentsRefetch,
  }));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("Renter detail summary resilience and isolation (FR-B2, FR-X1, FR-X2)", () => {
  it("distinguishes loading and authorized zero from errors", async () => {
    mocks.summaryState = {
      data: undefined,
      isLoading: true,
      isFetching: true,
      isError: false,
      isSuccess: false,
      error: null,
    };
    await mountPage(RENTER_A);
    expect(findPaidTotalCard().textContent).not.toContain(formatKwd(0, "en"));

    mocks.summaryState = {
      data: {
        full: { count: 0, total: 0 },
        partial: { count: 0, total: 0 },
        insurance: { count: 0, total: 0 },
        refunds: { count: 0, total: 0 },
        net: 0,
      },
      isLoading: false,
      isFetching: false,
      isError: false,
      isSuccess: true,
      error: null,
    };
    await mountPage(RENTER_A);
    const zeroCard = findPaidTotalCard();
    expect(zeroCard.textContent).toContain(formatKwd(0, "en"));
    expect(findRetryButton(zeroCard)).toBeNull();
  });

  it("shows an error and retries only the summary on a failed first read without mutating", async () => {
    mocks.summaryState = {
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: true,
      isSuccess: false,
      error: new Error("summary boom"),
    };
    await mountPage(RENTER_A);

    const card = findPaidTotalCard();
    expect(card.textContent).not.toContain(formatKwd(0, "en"));
    const retry = findRetryButton(card);
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());

    expect(mocks.summaryRefetch).toHaveBeenCalledTimes(1);
    expect(mocks.paymentsRefetch).not.toHaveBeenCalled();
    expect(mocks.setBlockedMutate).not.toHaveBeenCalled();
    expect(mocks.createPaymentMutate).not.toHaveBeenCalled();
  });

  it("hides the previous figure and shows error plus retry when a background summary refresh fails", async () => {
    mocks.summaryState = {
      data: {
        full: { count: 1, total: 220 },
        partial: { count: 0, total: 0 },
        insurance: { count: 0, total: 0 },
        refunds: { count: 0, total: 0 },
        net: 220,
      },
      isLoading: false,
      isFetching: false,
      isError: true,
      isSuccess: false,
      error: new Error("refresh failed"),
    };

    await mountPage(RENTER_A);

    const card = findPaidTotalCard();
    expect(card.textContent).not.toContain(formatKwd(220, "en"));
    expect(findRetryButton(card)).not.toBeNull();
  });

  it("keeps the successful total when the list fails, and keeps list rows when the summary fails", async () => {
    mocks.paymentsState = {
      data: { items: [], count: 0 },
      isLoading: false,
      isFetching: false,
      isError: true,
      isSuccess: false,
      error: new Error("list failed"),
    };
    await mountPage(RENTER_A);
    await openTab(dictionaries.en["tenants.allPayments"] ?? "All payments");
    expect(findPaidTotalCard().textContent).toContain(formatKwd(220, "en"));
    expect(container.textContent).toContain(dictionaries.en["common.error"]);

    mocks.summaryState = {
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: true,
      isSuccess: false,
      error: new Error("summary failed"),
    };
    mocks.paymentsState = {
      data: {
        items: [
          {
            id: "pay-1",
            code: "PAY-KEEP-LIST",
            amount: 50,
            currency: "KWD",
            method: "cash",
            payment_date: "2026-05-01",
            status: "confirmed",
          },
        ],
        count: 1,
      },
      isLoading: false,
      isFetching: false,
      isError: false,
      isSuccess: true,
      error: null,
    };
    await mountPage(RENTER_A);
    await openTab(dictionaries.en["tenants.allPayments"] ?? "All payments");

    expect(container.textContent).toContain("PAY-KEEP-LIST");
    expect(findRetryButton(findPaidTotalCard())).not.toBeNull();
  });

  it("never calls payment hooks with any ID other than the route's foreign Renter ID", async () => {
    mocks.tenantById.set(RENTER_FOREIGN, makeTenant(RENTER_FOREIGN, "Foreign Renter"));
    await mountPage(RENTER_FOREIGN);
    await openTab(dictionaries.en["tenants.allPayments"] ?? "All payments");
    expect(mocks.usePaymentsSummary).toHaveBeenCalled();
    expect(mocks.usePayments).toHaveBeenCalled();
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[0]).toEqual({ tenantId: RENTER_FOREIGN });
    }
    for (const call of mocks.usePayments.mock.calls) {
      expect((call[0] as { tenantId?: string }).tenantId).toBe(RENTER_FOREIGN);
    }
  });

  it("does not display a previous Renter's late summary response after the route changes", async () => {
    mocks.useRealSummary = true;
    const lateSummary = createDeferred<{ data: SummaryShape; error: null }>();
    mocks.rpc.mockImplementation((_fn: string, args: { p_tenant_id?: string }) =>
      args.p_tenant_id === RENTER_A
        ? lateSummary.promise
        : Promise.resolve({
            data: {
              full: { count: 1, total: 444 },
              partial: { count: 0, total: 0 },
              insurance: { count: 0, total: 0 },
              refunds: { count: 0, total: 0 },
              net: 444,
            },
            error: null,
          }),
    );

    await mountPage(RENTER_A);
    expect(findPaidTotalCard().textContent).not.toContain(formatKwd(999, "en"));

    await mountPage(RENTER_B);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(findPaidTotalCard().textContent).toContain(formatKwd(444, "en"));

    await act(async () => {
      lateSummary.resolve({
        data: {
          full: { count: 1, total: 999 },
          partial: { count: 0, total: 0 },
          insurance: { count: 0, total: 0 },
          refunds: { count: 0, total: 0 },
          net: 999,
        },
        error: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(findPaidTotalCard().textContent).not.toContain(formatKwd(999, "en"));
    expect(findPaidTotalCard().textContent).toContain(formatKwd(444, "en"));
  });
});
