/**
 * @vitest-environment jsdom
 *
 * اختبارات انكماش ترقيم صفحة الدفعات وإخلاء الكاش (Issue #30).
 *
 * Uses a real `QueryClient` and the real `usePayments` hook, mocking only
 * `@/integrations/supabase/client` at the boundary plus unrelated side-panel
 * hooks so cache eviction and fresh page-1 refetches are verified end to end.
 */
import { act, type ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface RecordedPaymentsRequest {
  from: number | null;
  to: number | null;
  head: boolean;
}

interface MockQueryResult {
  data: unknown;
  error: { code: string; message: string } | null;
  count: number | null;
  status: number;
}

const supabaseMocks = vi.hoisted(() => ({
  handlePayments: (_req: RecordedPaymentsRequest): MockQueryResult => ({
    data: [],
    error: null,
    count: 0,
    status: 200,
  }),
  requests: [] as RecordedPaymentsRequest[],
}));

/** ينشئ مُنشئ استعلام PostgREST مبسّطاً يسجّل النطاق ووضع `head`. */
function createPaymentsBuilder() {
  const req: RecordedPaymentsRequest = { from: null, to: null, head: false };
  const builder: Record<string, unknown> = {};
  builder.select = (_cols?: string, opts?: { head?: boolean }) => {
    req.head = Boolean(opts?.head);
    return builder;
  };
  for (const method of ["eq", "gte", "lte", "or", "order"]) {
    builder[method] = () => builder;
  }
  builder.range = (from: number, to: number) => {
    req.from = from;
    req.to = to;
    return builder;
  };
  builder.then = (resolve: (value: MockQueryResult) => unknown) => {
    supabaseMocks.requests.push(req);
    return Promise.resolve(supabaseMocks.handlePayments(req)).then(resolve);
  };
  return builder;
}

/** ينشئ مُنشئ استعلام فارغاً لجدول المستأجرين عند ربط أسماء الدفعات. */
function createTenantsBuilder() {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "in", "or", "limit"]) {
    builder[method] = () => builder;
  }
  builder.then = (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(resolve);
  return builder;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) =>
      table === "payments" ? createPaymentsBuilder() : createTenantsBuilder(),
  },
}));

const emptyQuery = <T,>(data: T) => ({ data, isLoading: false, isError: false, isSuccess: true });
const noopMutation = () => ({ mutateAsync: vi.fn(), isPending: false });

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: unknown }) => opts,
  Link: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ can: () => true, isLoading: false }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useCardVisibility", () => ({
  useCardVisibility: () => ({ isCardVisible: () => true }),
}));
vi.mock("@/hooks/usePaymentsSummary", () => ({ usePaymentsSummary: () => emptyQuery(null) }));
vi.mock("@/hooks/usePaymentAllocations", () => ({
  usePaymentAllocations: () => emptyQuery([]),
  useApplyPaymentAllocation: noopMutation,
}));
vi.mock("@/hooks/useReversePayment", () => ({ useReversePayment: noopMutation }));
vi.mock("@/hooks/useReceipts", () => ({ useReceipts: () => emptyQuery([]) }));
vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: () => emptyQuery({ items: [], count: 0 }),
}));
vi.mock("@/hooks/useContracts", () => ({
  useContracts: () => emptyQuery({ items: [], count: 0 }),
  primaryUnit: () => null,
}));
vi.mock("@/hooks/useTenants", () => ({
  useTenants: () => emptyQuery({ items: [], count: 0 }),
}));
vi.mock("@/hooks/useCompany", () => ({ useCompany: () => emptyQuery({ id: "company-1" }) }));
vi.mock("@/hooks/useOptionLists", () => ({
  useListDrivenOptions: () => [{ value: "cash", label: "Cash" }],
}));
vi.mock("@/fns/notifyPaymentSuccess", () => ({ notifyPaymentSuccessFn: vi.fn() }));
vi.mock("@/components/admin/PaymentSidePanels", () => ({
  InsurancePanel: () => null,
  PartialPaymentsPanel: () => null,
  RefundsPanel: () => null,
}));
vi.mock("@/components/admin/PaymentDocumentPrint", () => ({ PaymentDocumentPrint: () => null }));
vi.mock("@/components/admin/PaymentFiltersBar", () => ({ PaymentFiltersBar: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const { Route } = await import("@/routes/admin.payments");
const PaymentsPage = (Route as unknown as { component: ComponentType }).component;
const en = dictionaries.en;

const UNRELATED_QUERY_KEY = [
  "payments",
  {
    amountMax: undefined,
    amountMin: undefined,
    dateFrom: undefined,
    dateTo: undefined,
    method: "bank_transfer",
    page: 1,
    pageSize: 10,
    search: "",
    status: undefined,
    tenantId: undefined,
  },
] as const;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** ينشئ سجل دفعة اختبارياً كاملاً بالرمز المعطى. */
function makePayment(index: number, code: string) {
  return {
    id: `pay-${index}-${code}`,
    code,
    tenant_id: "tenant-1",
    amount: 100 + index,
    currency: "KWD",
    method: "cash",
    payment_date: "2026-09-01",
    created_at: `2026-09-01T10:${String(index % 60).padStart(2, "0")}:00Z`,
    status: "confirmed",
    reference: null,
    reversed_by_payment_id: null,
  };
}

/** ينشئ صفحة أولى من 10 دفعات بأسماء متسلسلة من `PAY-001` إلى `PAY-010`. */
function initialPageOneRows() {
  return Array.from({ length: 10 }, (_, idx) =>
    makePayment(idx + 1, `PAY-${String(idx + 1).padStart(3, "0")}`),
  );
}

/**
 * ينتظر استقرار الوعود وتحديثات `useEffect` وجدولة React Query عبر دورات `act` متتالية.
 *
 * Inside React `act`, passive `useEffect` state updates such as `setPage`
 * trigger the fresh page-1 query on a subsequent tick rather than the same one.
 */
async function flush(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

/** يركّب صفحة الدفعات ضمن `QueryClient` حقيقي وينتظر تحميل الصفحة الأولى. */
async function mount(): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <PaymentsPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

/** يضغط زر تنقّل الصفحات بحسب نصه وينتظر استقرار الطلبات الناتجة. */
async function clickButton(text: string): Promise<void> {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!button) throw new Error(`no button with text ${text}`);
  await act(async () => button.click());
  await flush();
}

/** يعدّ طلبات الصفحة الأولى غير الرأسية (`head: false`, `from: 0`). */
function pageOneFetchCount(): number {
  return supabaseMocks.requests.filter((req) => !req.head && req.from === 0).length;
}

beforeEach(() => {
  supabaseMocks.requests = [];
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: false,
      },
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("admin.payments paging shrink and error handling", () => {
  it("clamps from page 2 to 1 on 11->10 shrink, evicts stale active cache, and keeps unrelated cache", async () => {
    let pageOneCalls = 0;
    supabaseMocks.handlePayments = (req) => {
      if (req.head) return { data: null, error: null, count: 10, status: 200 };
      if (req.from === 0) {
        pageOneCalls += 1;
        if (pageOneCalls === 1) {
          return { data: initialPageOneRows(), error: null, count: 11, status: 200 };
        }
        return { data: [makePayment(101, "PAY-FRESH-001")], error: null, count: 10, status: 200 };
      }
      return {
        data: null,
        error: { code: "PGRST103", message: "Requested range not satisfiable" },
        count: null,
        status: 416,
      };
    };

    const unrelatedPayload = {
      items: [{ ...makePayment(999, "UNRELATED-CACHE"), tenant: null }],
      count: 1,
    };
    queryClient.setQueryData(UNRELATED_QUERY_KEY, unrelatedPayload);

    await mount();
    expect(container.textContent).toContain("PAY-001");
    expect(container.textContent).toContain("1 / 2");

    await clickButton(en["common.next"]);

    expect(container.textContent).not.toContain(en["common.empty"]);
    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).not.toContain("PAY-001");
    expect(container.textContent).toContain("PAY-FRESH-001");
    expect(container.textContent).toContain("1 / 1");
    expect(pageOneFetchCount()).toBe(2);
    expect(queryClient.getQueryData(UNRELATED_QUERY_KEY)).toEqual(unrelatedPayload);
  });

  it("shows error without 2/1 or stale page-1 rows when page 2 fails after page 1 succeeds", async () => {
    supabaseMocks.handlePayments = (req) => {
      if (req.from === 0) {
        return { data: initialPageOneRows(), error: null, count: 11, status: 200 };
      }
      return {
        data: null,
        error: { code: "500", message: "db error" },
        count: null,
        status: 500,
      };
    };

    await mount();
    expect(container.textContent).toContain("PAY-001");
    expect(container.textContent).toContain("1 / 2");

    await clickButton(en["common.next"]);

    expect(container.textContent).toContain(en["common.error"]);
    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).not.toContain("PAY-001");
    expect(container.textContent).toContain("2 / 2");

    const previousButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent?.trim() === en["common.previous"],
    );
    expect(previousButton?.disabled).toBe(false);
  });

  it("clamps from page 2 to 1 on 11->0 shrink, refetches offset 0, and shows empty 1/1 state", async () => {
    let pageOneCalls = 0;
    supabaseMocks.handlePayments = (req) => {
      if (req.head) return { data: null, error: null, count: 0, status: 200 };
      if (req.from === 0) {
        pageOneCalls += 1;
        if (pageOneCalls === 1) {
          return { data: initialPageOneRows(), error: null, count: 11, status: 200 };
        }
        return { data: [], error: null, count: 0, status: 200 };
      }
      return {
        data: null,
        error: { code: "PGRST103", message: "Requested range not satisfiable" },
        count: null,
        status: 416,
      };
    };

    await mount();
    expect(container.textContent).toContain("1 / 2");

    await clickButton(en["common.next"]);

    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).toContain("1 / 1");
    expect(container.textContent).toContain(en["common.empty"]);
    expect(pageOneFetchCount()).toBe(2);
  });
});
