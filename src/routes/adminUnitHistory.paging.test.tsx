/**
 * @vitest-environment jsdom
 *
 * اختبارات ترقيم صفحة تفاصيل الوحدة وفرز الصفحة المحلية (Spec 003 PR C · T304a).
 *
 * تتحقّق من عبور أكثر من 200 سجل أقدم رغم وجود أكثر من 200 سجل أحدث غير ذي صلة،
 * والتبديل بين الحالية والمؤرشفة، واستقلال الترقيم بين التبويبات، وبقاء العقد النشط
 * مستقلاً، وفرز الصفحة المحلية دون إعادة جلب، وفشل الصفحة الثانية، وتقليص العدد
 * مع إخلاء الذاكرة المخبّأة قبل العرض.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UNIT_U = "unit-u-1111";
const UNIT_V = "unit-v-2222";
const PAGE_SIZE = 50;

type ContractRow = {
  id: string;
  unitId: string;
  code: string;
  state: "active" | "draft" | "expired" | "terminated";
  archived_at: string | null;
  created_at: string;
  start_date: string;
  end_date: string;
  monthly_amount: number;
  tenant: { id: string; name: string };
};

type InvoiceRow = {
  id: string;
  unitId: string;
  code: string;
  period_year: number;
  period_month: number;
  state: string;
  total: number;
  balance: number;
  created_at: string;
};

type PaymentRow = {
  id: string;
  unitId: string;
  code: string;
  method: "cash";
  status: "confirmed" | "pending" | "reversed";
  amount: number;
  payment_date: string;
  created_at: string;
};

const mocks = vi.hoisted(() => ({
  params: { id: "unit-u-1111" },
  contracts: [] as ContractRow[],
  invoices: [] as InvoiceRow[],
  payments: [] as PaymentRow[],
  contractCalls: [] as Array<Record<string, unknown>>,
  invoiceCalls: [] as Array<Record<string, unknown>>,
  paymentCalls: [] as Array<Record<string, unknown>>,
  failContractsPage2: false,
  failInvoicesPage2: false,
  failPaymentsPage2: false,
  contractsCountOverride: null as number | null,
}));

/** يبني مجموعة عقود تتضمن سجلات أحدث غير مطابقة وأكثر من 200 سجل مطابق بأوقات متساوية. */
function seedContracts(unitId: string, matchingCount: number, activeCode = "CNT-ACTIVE-OLD") {
  const newerOther: ContractRow[] = Array.from({ length: 210 }, (_, i) => ({
    id: `c-other-${i}`,
    unitId: "other-unit",
    code: `OTH-${String(i).padStart(4, "0")}`,
    state: "active",
    archived_at: null,
    created_at: "2026-12-01T00:00:00Z",
    start_date: "2026-01-01",
    end_date: "2026-12-31",
    monthly_amount: 100,
    tenant: { id: `t-o-${i}`, name: `Other ${i}` },
  }));
  const matching: ContractRow[] = Array.from({ length: matchingCount }, (_, i) => {
    const isLast = i === matchingCount - 1;
    const isExpired = i === 1;
    const isTerminated = i === 2;
    const isArchived = i === 3;
    return {
      id: `c-${unitId}-${String(i).padStart(4, "0")}`,
      unitId,
      code: isLast ? activeCode : `CNT-${String(i).padStart(4, "0")}`,
      state: isLast ? "active" : isExpired ? "expired" : isTerminated ? "terminated" : "draft",
      archived_at: isArchived ? "2026-06-01T00:00:00Z" : null,
      created_at: "2025-01-01T12:00:00Z",
      start_date: "2025-01-01",
      end_date: "2026-12-31",
      monthly_amount: 200 + i,
      tenant: { id: `t-${i}`, name: `Renter ${String(matchingCount - i).padStart(3, "0")}` },
    };
  });
  return [...newerOther, ...matching];
}

/** يبني فواتير أحدث غير مطابقة وأكثر من 200 فاتورة مطابقة بأوقات إنشاء متساوية. */
function seedInvoices(unitId: string, matchingCount: number): InvoiceRow[] {
  const newerOther: InvoiceRow[] = Array.from({ length: 210 }, (_, i) => ({
    id: `i-other-${i}`,
    unitId: "other-unit",
    code: `OTH-INV-${String(i).padStart(4, "0")}`,
    period_year: 2026,
    period_month: 12,
    state: "due",
    total: 50,
    balance: 50,
    created_at: "2026-12-01T00:00:00Z",
  }));
  const matching: InvoiceRow[] = Array.from({ length: matchingCount }, (_, i) => ({
    id: `i-${unitId}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `INV-${String(i).padStart(4, "0")}`,
    period_year: 2025 + (Math.floor(i / 12) % 2),
    period_month: (i % 12) + 1,
    state: "due",
    total: 300,
    balance: 150,
    created_at: "2025-01-01T12:00:00Z",
  }));
  return [...newerOther, ...matching];
}

/** يبني مدفوعات أحدث غير مطابقة وأكثر من 200 دفعة مطابقة بأوقات إنشاء متساوية. */
function seedPayments(unitId: string, matchingCount: number): PaymentRow[] {
  const newerOther: PaymentRow[] = Array.from({ length: 210 }, (_, i) => ({
    id: `p-other-${i}`,
    unitId: "other-unit",
    code: `OTH-PAY-${String(i).padStart(4, "0")}`,
    method: "cash",
    status: "confirmed",
    amount: 10,
    payment_date: "2026-12-01",
    created_at: "2026-12-01T00:00:00Z",
  }));
  const matching: PaymentRow[] = Array.from({ length: matchingCount }, (_, i) => ({
    id: `p-${unitId}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `PAY-${String(i).padStart(4, "0")}`,
    method: "cash",
    status: i % 5 === 0 ? "reversed" : "confirmed",
    amount: 100 + i,
    payment_date: "2025-01-10",
    created_at: "2025-01-01T12:00:00Z",
  }));
  return [...newerOther, ...matching];
}

/** يبني نتيجة ثابتة لنماذج الوحدة والعقار والعلامة التجارية. */
function okStatic<T>(data: T) {
  return {
    data,
    isLoading: false,
    isPending: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  };
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    options,
    ...options,
    useParams: () => mocks.params,
  }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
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
vi.mock("@/hooks/useUnits", () => ({
  useUnit: (id: string) =>
    okStatic({
      id,
      name: `Unit ${id}`,
      code: "U-1",
      property_id: "prop-1",
      type: "shop",
      status: "occupied",
      area: 40,
      electricity_meter_ownership: "owner",
      default_rent: 200,
    }),
}));
vi.mock("@/hooks/useProperties", () => ({
  useProperty: () => okStatic({ id: "prop-1", name_ar: "عقار 1", name_en: "Property 1" }),
}));
vi.mock("@/hooks/useLinkedBrand", () => ({
  useBrandForUnit: () => okStatic(null),
  useBrandForContract: () => okStatic(null),
}));
vi.mock("@/hooks/useOptionLists", () => ({ useCatalogueLabel: () => (v: string) => v }));
vi.mock("@/lib/exportAudit", () => ({ auditPrint: vi.fn() }));

vi.mock("@/hooks/useContracts", () => ({
  useContracts: (params: Record<string, unknown> = {}, enabled = true) => {
    mocks.contractCalls.push({ ...params, enabled });
    return useQuery({
      queryKey: ["contracts", params],
      enabled,
      queryFn: async () => {
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? PAGE_SIZE;
        if (mocks.failContractsPage2 && page === 2) throw new Error("contracts page 2 failed");
        const mode = (params.archiveMode as string) ?? "current";
        const filtered = mocks.contracts
          .filter((c) => c.unitId === params.unitId)
          .filter((c) => {
            const ended =
              Boolean(c.archived_at) || c.state === "expired" || c.state === "terminated";
            return mode === "archived" ? ended : !ended;
          })
          .filter((c) => (!params.state ? true : c.state === params.state))
          .sort((a, b) =>
            a.created_at === b.created_at
              ? a.id < b.id
                ? -1
                : 1
              : b.created_at.localeCompare(a.created_at),
          );
        const count = mocks.contractsCountOverride ?? filtered.length;
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count };
      },
    });
  },
}));

vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: (params: Record<string, unknown> = {}, enabled = true) => {
    mocks.invoiceCalls.push({ ...params, enabled });
    return useQuery({
      queryKey: ["invoices", params],
      enabled,
      queryFn: async () => {
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? PAGE_SIZE;
        if (mocks.failInvoicesPage2 && page === 2) throw new Error("invoices page 2 failed");
        const filtered = mocks.invoices
          .filter((inv) => inv.unitId === params.lineUnitId)
          .sort((a, b) =>
            a.created_at === b.created_at
              ? a.code < b.code
                ? 1
                : -1
              : b.created_at.localeCompare(a.created_at),
          );
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count: filtered.length };
      },
    });
  },
}));

vi.mock("@/hooks/useUnitPayments", () => ({
  useUnitPayments: (params: Record<string, unknown>, enabled = true) => {
    mocks.paymentCalls.push({ ...params, enabled });
    return useQuery({
      queryKey: ["payments", "unit", params],
      enabled,
      queryFn: async () => {
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? PAGE_SIZE;
        if (mocks.failPaymentsPage2 && page === 2) throw new Error("payments page 2 failed");
        const filtered = mocks.payments
          .filter((p) => p.unitId === params.unitId)
          .sort((a, b) =>
            a.created_at === b.created_at
              ? a.id < b.id
                ? 1
                : -1
              : b.created_at.localeCompare(a.created_at),
          );
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count: filtered.length };
      },
    });
  },
}));

const { Route } = await import("@/routes/admin.units.$id");
const UnitDetailPage = (Route.options as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب صفحة تفاصيل الوحدة داخل `QueryClient` حقيقي وينتظر استقرار الاستعلامات. */
async function mountPage(unitId = UNIT_U): Promise<void> {
  mocks.params = { id: unitId };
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
          <UnitDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

/** يصرف دورات React Query حتى تُحسم الوعود المتتابعة. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** يضغط زراً بالنص الدقيق وينتظر التحديث. */
async function clickButton(label: string): Promise<void> {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`Button "${label}" not found`);
  await act(async () => btn.click());
  await flush();
}

/** ينشّط تبويب Radix باستخدام `mousedown` كما يتطلب مكوّن التبويب. */
async function openTab(label: string): Promise<void> {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(
    (el) => el.textContent?.trim() === label,
  );
  if (!tab) throw new Error(`Tab "${label}" not found`);
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await flush();
}

/** يقرأ قيم العمود الأول (الكود) من الصفوف المعروضة حالياً. */
function visibleCodes(): string[] {
  return [...container.querySelectorAll("tbody tr")].map(
    (tr) => tr.querySelector("td")?.textContent?.trim() ?? "",
  );
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.contracts = seedContracts(UNIT_U, 205);
  mocks.invoices = seedInvoices(UNIT_U, 205);
  mocks.payments = seedPayments(UNIT_U, 205);
  mocks.contractCalls = [];
  mocks.invoiceCalls = [];
  mocks.paymentCalls = [];
  mocks.failContractsPage2 = false;
  mocks.failInvoicesPage2 = false;
  mocks.failPaymentsPage2 = false;
  mocks.contractsCountOverride = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("UnitDetailPage server-side paging and sorting (Spec 003 PR C · T304a)", () => {
  it("traverses > 200 matching rows across 50-row pages despite > 200 newer unrelated rows", async () => {
    await mountPage(UNIT_U);
    const seenContracts = new Set<string>();
    for (let page = 1; page <= 5; page += 1) {
      const codes = visibleCodes();
      expect(codes.length).toBeGreaterThan(0);
      expect(codes.length).toBeLessThanOrEqual(PAGE_SIZE);
      for (const c of codes) seenContracts.add(c);
      if (page < 5) await clickButton(dictionaries.en["common.next"]);
    }
    expect(seenContracts.size).toBe(202);
    expect(container.textContent).toContain("CNT-ACTIVE-OLD");

    await openTab(dictionaries.en["invoices.title"]);
    const seenInvoices = new Set<string>();
    for (let page = 1; page <= 5; page += 1) {
      for (const code of visibleCodes()) seenInvoices.add(code);
      if (page < 5) await clickButton(dictionaries.en["common.next"]);
    }
    expect(seenInvoices.size).toBe(205);

    await openTab(dictionaries.en["payments.title"]);
    const seenPayments = new Set<string>();
    for (let page = 1; page <= 5; page += 1) {
      for (const code of visibleCodes()) seenPayments.add(code);
      if (page < 5) await clickButton(dictionaries.en["common.next"]);
    }
    expect(seenPayments.size).toBe(205);
  });

  it("switches Current/Archived, resets page, and keeps active contract card intact", async () => {
    await mountPage(UNIT_U);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("CNT-ACTIVE-OLD");

    await clickButton(dictionaries.en["archive.view.archived"]);
    const archivedCodes = visibleCodes();
    expect(archivedCodes).toHaveLength(3);
    expect(container.textContent).toContain("CNT-ACTIVE-OLD");
    expect(mocks.contractCalls.at(-1)).toMatchObject({ archiveMode: "archived", page: 1 });
  });

  it("sorts Renter name and Invoice period only within the loaded page without refetching", async () => {
    await mountPage(UNIT_U);
    const beforeContractCalls = mocks.contractCalls.length;
    const initialCodes = visibleCodes();
    await clickButton(dictionaries.en["tenants.title"]);
    expect(visibleCodes()).not.toEqual(initialCodes);
    expect(new Set(visibleCodes())).toEqual(new Set(initialCodes));
    expect(mocks.contractCalls.length).toBe(beforeContractCalls);
    expect(container.textContent).toContain("CNT-ACTIVE-OLD");

    await openTab(dictionaries.en["invoices.title"]);
    const beforeInvoiceCalls = mocks.invoiceCalls.length;
    const initialInvCodes = visibleCodes();
    await clickButton(dictionaries.en["invoices.period"]);
    expect(new Set(visibleCodes())).toEqual(new Set(initialInvCodes));
    expect(mocks.invoiceCalls.length).toBe(beforeInvoiceCalls);
  });

  it("resets all tab pages and archive mode when switching unit id", async () => {
    mocks.contracts.push(...seedContracts(UNIT_V, 60, "CNT-V-ACTIVE"));
    await mountPage(UNIT_U);
    await clickButton(dictionaries.en["common.next"]);
    await clickButton(dictionaries.en["archive.view.archived"]);
    await mountPage(UNIT_V);
    expect(mocks.contractCalls.at(-1)).toMatchObject({
      unitId: UNIT_V,
      archiveMode: "current",
      page: 1,
    });
    expect(container.textContent).toContain("CNT-V-ACTIVE");
  });

  it("never shows 2 / 1 on failed page 2, supports retry and backToFirstPage, and handles count shrink", async () => {
    mocks.failContractsPage2 = true;
    await mountPage(UNIT_U);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).toContain(dictionaries.en["common.retry"]);
    expect(container.textContent).toContain(dictionaries.en["common.backToFirstPage"]);

    mocks.failContractsPage2 = false;
    await clickButton(dictionaries.en["common.retry"]);
    expect(visibleCodes()).toHaveLength(PAGE_SIZE);

    mocks.contracts = seedContracts(UNIT_U, 40);
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["contracts"], type: "active" });
    });
    await flush();
    expect(container.textContent).not.toContain("2 / 1");
    expect(visibleCodes().length).toBeLessThanOrEqual(40);
  });
});
