/**
 * @vitest-environment jsdom
 *
 * اختبارات ارتداد الجولة الأولى لصفحة تفاصيل الوحدة (PR #44 · Round 1).
 *
 * تغطي ثلاثة عيوب حُدّدت في المراجعة:
 * 3. ربط بطاقة شعار المتجر بالعقد النشط المحسوم فقط (`useBrandForContract`) لا بالوحدة.
 * 4. إخلاء الصفحات المخبّأة الشقيقة عند تقليص العدد حتى لو بقيت الصفحة الحالية ضمن النطاق.
 * 5. حفظ حالة الصفحة ونمط الأرشفة لكل تبويب عند التبديل مع عدم إعادة جلب التبويب الخامل،
 *    وإعادة الضبط عند تبديل الوحدة.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import type { LinkedBrand } from "@/hooks/useLinkedBrand";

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

const ACTIVE_BRAND: LinkedBrand = {
  id: "brand-active",
  slug: "active-shop",
  name_ar: "متجر نشط",
  name_en: "Active Shop Brand",
  logoUrl: null,
  contractId: "c-act-1",
};

const STALE_UNIT_BRAND: LinkedBrand = {
  id: "brand-stale",
  slug: "stale-shop",
  name_ar: "متجر قديم",
  name_en: "Stale Unit Brand",
  logoUrl: null,
  contractId: "c-old-0",
};

const mocks = vi.hoisted(() => ({
  params: { id: "unit-u-1111" },
  contracts: [] as ContractRow[],
  invoices: [] as InvoiceRow[],
  contractQueryFnCalls: [] as Array<Record<string, unknown>>,
  invoiceQueryFnCalls: [] as Array<Record<string, unknown>>,
  activeContractData: null as ContractRow | null,
  activeContractError: null as Error | null,
  brandError: null as Error | null,
  brandForContractArgs: [] as Array<string | null>,
  brandForUnitArgs: [] as Array<string | null>,
}));

/** يبني عقوداً للوحدة بترتيب حتمي مع إمكانية تعيين بادئة كود للصف الأول لتمييز البيانات الجديدة. */
function seedContracts(
  unitId: string,
  count: number,
  options: { archived?: boolean; firstCode?: string } = {},
): ContractRow[] {
  const { archived = false, firstCode } = options;
  return Array.from({ length: count }, (_, i) => ({
    id: `c-${unitId}-${archived ? "arch" : "curr"}-${String(i).padStart(4, "0")}`,
    unitId,
    code:
      i === 0 && firstCode
        ? firstCode
        : `${archived ? "ARC" : "CNT"}-${String(i).padStart(4, "0")}`,
    state: archived ? "expired" : "draft",
    archived_at: archived ? "2026-06-01T00:00:00Z" : null,
    created_at: "2025-01-01T12:00:00Z",
    start_date: "2025-01-01",
    end_date: "2026-12-31",
    monthly_amount: 200 + i,
    tenant: { id: `t-${i}`, name: `Renter ${i}` },
  }));
}

/** يبني فواتير للوحدة بترتيب حتمي لاختبار حفظ صفحة التبويب. */
function seedInvoices(unitId: string, count: number): InvoiceRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `i-${unitId}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `INV-${String(i).padStart(4, "0")}`,
    period_year: 2025,
    period_month: (i % 12) + 1,
    state: "due",
    total: 300,
    balance: 150,
    created_at: "2025-01-01T12:00:00Z",
  }));
}

/** يبني استجابة استعلام ثابتة وناجحة للوحدة والعقار والعلامة التجارية. */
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
  useBrandForUnit: (unitId: string | null) => {
    mocks.brandForUnitArgs.push(unitId);
    return okStatic(unitId ? STALE_UNIT_BRAND : null);
  },
  useBrandForContract: (contractId: string | null) => {
    mocks.brandForContractArgs.push(contractId);
    return useQuery({
      queryKey: ["linked-brand", "contract", contractId],
      enabled: Boolean(contractId),
      queryFn: async () => {
        if (mocks.brandError) throw mocks.brandError;
        return contractId === "c-act-1" ? ACTIVE_BRAND : null;
      },
    });
  },
}));

vi.mock("@/hooks/useOptionLists", () => ({ useCatalogueLabel: () => (v: string) => v }));
vi.mock("@/lib/exportAudit", () => ({ auditPrint: vi.fn() }));

vi.mock("@/hooks/useContracts", () => ({
  useContracts: (params: Record<string, unknown> = {}, enabled = true) =>
    useQuery({
      queryKey: ["contracts", params],
      enabled,
      queryFn: async () => {
        mocks.contractQueryFnCalls.push({ ...params });
        if (params.state === "active" && params.pageSize === 1) {
          if (mocks.activeContractError) throw mocks.activeContractError;
          return {
            items: mocks.activeContractData ? [mocks.activeContractData] : [],
            count: mocks.activeContractData ? 1 : 0,
          };
        }
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? PAGE_SIZE;
        const mode = (params.archiveMode as string) ?? "current";
        const filtered = mocks.contracts
          .filter((c) => c.unitId === params.unitId)
          .filter((c) => {
            const ended =
              Boolean(c.archived_at) || c.state === "expired" || c.state === "terminated";
            return mode === "archived" ? ended : !ended;
          })
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count: filtered.length };
      },
    }),
}));

vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: (params: Record<string, unknown> = {}, enabled = true) =>
    useQuery({
      queryKey: ["invoices", params],
      enabled,
      queryFn: async () => {
        mocks.invoiceQueryFnCalls.push({ ...params });
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? PAGE_SIZE;
        const filtered = mocks.invoices
          .filter((inv) => inv.unitId === params.lineUnitId)
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count: filtered.length };
      },
    }),
}));

vi.mock("@/hooks/useUnitPayments", () => ({
  useUnitPayments: (params: Record<string, unknown>, enabled = true) =>
    useQuery({
      queryKey: ["payments", "unit", params],
      enabled,
      queryFn: async () => ({ items: [], count: 0 }),
    }),
}));

const { Route } = await import("@/routes/admin.units.$id");
const UnitDetailPage = (Route.options as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب صفحة تفاصيل الوحدة داخل `QueryClient` محدد وينتظر استقرار الاستعلامات. */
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

/** يصرف دورات React Query حتى تُحسم جميع الوعود. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** يضغط زراً بالنص الدقيق وينتظر إعادة العرض. */
async function clickButton(label: string): Promise<void> {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`Button "${label}" not found`);
  await act(async () => btn.click());
  await flush();
}

/** ينشّط تبويباً عبر حدث `mousedown` كما يتطلب مكوّن Radix Tabs. */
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

/** يعيد قيم عمود الكود للصفوف المعروضة في الجدول النشط. */
function visibleCodes(): string[] {
  return [...container.querySelectorAll("tbody tr")].map(
    (tr) => tr.querySelector("td")?.textContent?.trim() ?? "",
  );
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  mocks.contracts = [
    ...seedContracts(UNIT_U, 130, { firstCode: "CNT-OLD-P1" }),
    ...seedContracts(UNIT_U, 110, { archived: true }),
    ...seedContracts(UNIT_V, 60),
  ];
  mocks.invoices = [...seedInvoices(UNIT_U, 110), ...seedInvoices(UNIT_V, 60)];
  mocks.contractQueryFnCalls = [];
  mocks.invoiceQueryFnCalls = [];
  mocks.activeContractData = null;
  mocks.activeContractError = null;
  mocks.brandError = null;
  mocks.brandForContractArgs = [];
  mocks.brandForUnitArgs = [];
});

afterEach(() => {
  if (root) act(() => root.unmount());
  root = undefined as unknown as Root;
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("Round 1 Finding 3: StoreLogoCard follows resolved active contract only", () => {
  it("calls useBrandForContract with active contract id, never useBrandForUnit, and clears brand on empty/error", async () => {
    mocks.activeContractData = {
      id: "c-act-1",
      unitId: UNIT_U,
      code: "CNT-ACT-1",
      state: "active",
      archived_at: null,
      created_at: "2026-01-01T00:00:00Z",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
      monthly_amount: 450,
      tenant: { id: "t-1", name: "Renter Active" },
    };
    await mountPage(UNIT_U);
    expect(mocks.brandForContractArgs.at(-1)).toBe("c-act-1");
    expect(container.textContent).toContain(dictionaries.en["store.linked"]);
    expect(container.textContent).toContain(ACTIVE_BRAND.name_en);
    expect(container.textContent).toContain("Renter Active");
    expect(container.textContent).not.toContain("Stale Unit Brand");

    mocks.activeContractData = null;
    queryClient.clear();
    await mountPage(UNIT_U);
    expect(mocks.brandForContractArgs.at(-1)).toBeNull();
    expect(container.textContent).not.toContain(dictionaries.en["store.linked"]);
    expect(container.textContent).not.toContain(ACTIVE_BRAND.name_en);

    mocks.activeContractError = new Error("active lookup failed");
    queryClient.clear();
    await mountPage(UNIT_U);
    expect(mocks.brandForContractArgs.at(-1)).toBeNull();
    expect(container.textContent).not.toContain(dictionaries.en["store.linked"]);
    expect(container.textContent).not.toContain(ACTIVE_BRAND.name_en);
  });
});

describe("Issue #45 US2: StoreLogoCard hides when brand refetch fails after success", () => {
  it("hides the real StoreLogoCard while cached brand data stays and active contract remains intact", async () => {
    mocks.activeContractData = {
      id: "c-act-1",
      unitId: UNIT_U,
      code: "CNT-ACT-1",
      state: "active",
      archived_at: null,
      created_at: "2026-01-01T00:00:00Z",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
      monthly_amount: 450,
      tenant: { id: "t-1", name: "Renter Active" },
    };

    await mountPage(UNIT_U);
    const brandKey = ["linked-brand", "contract", "c-act-1"] as const;
    expect(queryClient.getQueryData(brandKey)).toEqual(ACTIVE_BRAND);
    expect(container.textContent).toContain(dictionaries.en["store.linked"]);
    expect(container.textContent).toContain(ACTIVE_BRAND.name_en);
    expect(container.textContent).toContain("CNT-ACT-1");

    // فشل refetch حقيقي للعلامة وحدها مع بقاء القيمة السابقة في الذاكرة وثبات العقد النشط
    mocks.brandError = new Error("brand refetch failed");
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: brandKey });
    });
    await flush();

    expect(queryClient.getQueryState(brandKey)?.status).toBe("error");
    expect(queryClient.getQueryData(brandKey)).toEqual(ACTIVE_BRAND);
    expect(container.textContent).toContain("CNT-ACT-1");
    expect(container.textContent).toContain("Renter Active");
    expect(container.textContent).not.toContain(dictionaries.en["store.linked"]);
    expect(container.textContent).not.toContain(ACTIVE_BRAND.name_en);
  });
});

describe("Round 1 Finding 4: count shrink while current page remains valid evicts sibling cached pages", () => {
  it("refetches page 1 with fresh rows and updated total instead of serving stale cached page 1", async () => {
    await mountPage(UNIT_U);
    expect(visibleCodes()[0]).toBe("CNT-OLD-P1");
    expect(container.textContent).toContain("1 / 3");

    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");

    // تقليص البيانات من 130 إلى 80 مع تغيير كود أول صف في الصفحة الأولى
    // بينما تبقى الصفحة الثانية (2 / 2) صالحة داخل النطاق.
    mocks.contracts = [
      ...seedContracts(UNIT_U, 80, { firstCode: "CNT-FRESH-P1" }),
      ...seedContracts(UNIT_U, 110, { archived: true }),
    ];
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["contracts"], type: "active" });
    });
    await flush();
    expect(container.textContent).toContain("2 / 2");

    await clickButton(dictionaries.en["common.previous"]);
    expect(visibleCodes()[0]).toBe("CNT-FRESH-P1");
    expect(visibleCodes()[0]).not.toBe("CNT-OLD-P1");
    expect(container.textContent).toContain("1 / 2");
    expect(container.textContent).not.toContain("1 / 3");
  });
});

describe("Round 1 Finding 5: tab switch preserves page and archiveMode without refetching inactive tabs", () => {
  it("keeps Contracts archived page 2 and Invoices page 2 across tab switches and resets on unit switch", async () => {
    await mountPage(UNIT_U);
    await clickButton(dictionaries.en["archive.view.archived"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");

    const contractsBeforeInvoices = mocks.contractQueryFnCalls.length;
    await openTab(dictionaries.en["invoices.title"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");
    expect(mocks.contractQueryFnCalls.length).toBe(contractsBeforeInvoices);

    await openTab(dictionaries.en["contracts.title"]);
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("ARC-")).toBe(true);

    await openTab(dictionaries.en["invoices.title"]);
    expect(container.textContent).toContain("2 / 3");

    await mountPage(UNIT_V);
    expect(mocks.contractQueryFnCalls.at(-1)).toMatchObject({
      unitId: UNIT_V,
      archiveMode: "current",
      page: 1,
    });
    expect(container.textContent).toContain("1 / 2");

    await openTab(dictionaries.en["invoices.title"]);
    expect(mocks.invoiceQueryFnCalls.at(-1)).toMatchObject({
      lineUnitId: UNIT_V,
      page: 1,
    });
    expect(container.textContent).toContain("1 / 2");
  });
});
