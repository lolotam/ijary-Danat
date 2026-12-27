/**
 * @vitest-environment jsdom
 *
 * اختبارات سحب إذن القراءة واستعادته في تبويبات سجل الوحدة (#45 · T003).
 *
 * تستخدم `QueryClient` حقيقياً بـ `staleTime` موجب لا ينتهي أثناء الاختبار
 * ومفاتيح استعلام مطابقة للخطّافات الفعلية (مع قيمها الافتراضية)، دون محاكاة
 * الإخلاء. تغطي التبويبات الثلاثة بدورة grant -> revoke -> shrink -> regrant
 * على الصفحة الثانية، وبقاء التبويب الخامل دون جلب، وبقاء المفاتيح غير المعنية،
 * وانعدام البيانات القديمة أثناء المنع والانتظار والفشل.
 */
import { act } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnitHistoryTabs } from "@/components/admin/unit-detail/UnitHistoryTabs";
import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UNIT_U = "unit-u-1111";
const UNIT_V = "unit-v-2222";
const PAGE_SIZE = 50;
const LONG_STALE_MS = 60_000;

type Deferred = { promise: Promise<void>; resolve: () => void };

/** ينشئ وعداً قابلاً للتحكم لاختبار حالة الانتظار أثناء إعادة منح الإذن. */
function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const CONTRACT_DEFAULTS = {
  page: 1,
  pageSize: 10,
  search: "",
  state: undefined,
  tenantId: undefined,
  unitId: undefined,
  archiveMode: "current",
};

const INVOICE_DEFAULTS = {
  contractId: undefined,
  disputed: undefined,
  fetchAll: false,
  lineUnitId: undefined,
  overdue: undefined,
  page: 1,
  pageSize: 10,
  periodMonth: undefined,
  periodYear: undefined,
  propertyId: undefined,
  search: "",
  sortAsc: false,
  sortField: "created_at",
  state: undefined,
  tenantId: undefined,
  unitId: undefined,
};

/** يبني مفتاح عقود مطابقاً تماماً لـ `useContracts` بما في ذلك القيم الافتراضية. */
const contractKey = (params: Record<string, unknown> = {}) =>
  ["contracts", { ...CONTRACT_DEFAULTS, ...params }] as const;

/** يبني مفتاح فواتير مطابقاً تماماً لـ `useInvoices` بما في ذلك القيم الافتراضية. */
const invoiceKey = (params: Record<string, unknown> = {}) =>
  ["invoices", { ...INVOICE_DEFAULTS, ...params }] as const;

/** يبني مفتاح دفعات وحدة مطابقاً تماماً لـ `useUnitPayments` مع قيمه الافتراضية. */
const unitPaymentKey = (params: Record<string, unknown>) =>
  ["payments", "unit", { page: 1, pageSize: 50, ...params }] as const;

const SENTINEL = { items: [{ id: "keep" }], count: 1 };

/** يزرع مفاتيح حارسة بمحتوى مشترك ويعيد دالة للتحقق من بقائها دون تغيير. */
function seedSentinels(client: QueryClient, entries: Array<[readonly unknown[], unknown]>) {
  for (const [key, value] of entries) client.setQueryData(key, value);
  return () => {
    for (const [key, value] of entries) expect(client.getQueryData(key)).toEqual(value);
  };
}

const mocks = vi.hoisted(() => ({
  contracts: [] as ReturnType<typeof seedContracts>,
  invoices: [] as ReturnType<typeof seedInvoices>,
  payments: [] as ReturnType<typeof seedPayments>,
  contractCalls: [] as Array<Record<string, unknown>>,
  invoiceCalls: [] as Array<Record<string, unknown>>,
  paymentCalls: [] as Array<Record<string, unknown>>,
  contractGate: null as Deferred | null,
  invoiceGate: null as Deferred | null,
  paymentGate: null as Deferred | null,
  contractError: null as Error | null,
  invoiceError: null as Error | null,
  paymentError: null as Error | null,
}));

/** يبني عقوداً بترتيب حتمي مع بادئة كود لتمييز البيانات القديمة عن الجديدة. */
function seedContracts(
  unitId: string,
  count: number,
  options: { archived?: boolean; prefix?: string } = {},
) {
  const { archived = false, prefix = archived ? "ARC" : "CNT" } = options;
  return Array.from({ length: count }, (_, i) => ({
    id: `c-${unitId}-${archived ? "arch" : "curr"}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `${prefix}-${String(i).padStart(4, "0")}`,
    state: (archived ? "expired" : "draft") as "active" | "draft" | "expired" | "terminated",
    archived_at: archived ? "2026-06-01T00:00:00Z" : null,
    created_at: "2025-01-01T12:00:00Z",
    start_date: "2025-01-01",
    end_date: "2026-12-31",
    monthly_amount: 200 + i,
    tenant: { id: `t-${i}`, name: `Renter ${i}` },
  }));
}

/** يبني فواتير بترتيب حتمي مع بادئة كود لتمييز البيانات القديمة عن الجديدة. */
function seedInvoices(unitId: string, count: number, prefix = "INV") {
  return Array.from({ length: count }, (_, i) => ({
    id: `i-${unitId}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `${prefix}-${String(i).padStart(4, "0")}`,
    period_year: 2025,
    period_month: (i % 12) + 1,
    state: "due",
    total: 300,
    balance: 150,
    created_at: "2025-01-01T12:00:00Z",
  }));
}

/** يبني مدفوعات بترتيب حتمي مع بادئة كود لتمييز البيانات القديمة عن الجديدة. */
function seedPayments(unitId: string, count: number, prefix = "PAY") {
  return Array.from({ length: count }, (_, i) => ({
    id: `p-${unitId}-${String(i).padStart(4, "0")}`,
    unitId,
    code: `${prefix}-${String(i).padStart(4, "0")}`,
    method: "cash" as const,
    status: "confirmed" as const,
    amount: 100 + i,
    payment_date: "2025-01-10",
    created_at: "2025-01-01T12:00:00Z",
  }));
}

vi.mock("@/hooks/useContracts", () => ({
  useContracts: (params: Record<string, unknown> = {}, enabled = true) =>
    useQuery({
      queryKey: contractKey(params),
      enabled,
      queryFn: async () => {
        mocks.contractCalls.push({ ...params });
        if (mocks.contractGate) await mocks.contractGate.promise;
        if (mocks.contractError) throw mocks.contractError;
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? 10;
        const mode = (params.archiveMode as string) ?? "current";
        const filtered = mocks.contracts
          .filter((c) => c.unitId === params.unitId)
          .filter((c) => {
            const ended =
              Boolean(c.archived_at) || c.state === "expired" || c.state === "terminated";
            return mode === "all" ? true : mode === "archived" ? ended : !ended;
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
      queryKey: invoiceKey(params),
      enabled,
      queryFn: async () => {
        mocks.invoiceCalls.push({ ...params });
        if (mocks.invoiceGate) await mocks.invoiceGate.promise;
        if (mocks.invoiceError) throw mocks.invoiceError;
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? 10;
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
      queryKey: unitPaymentKey(params),
      enabled,
      queryFn: async () => {
        mocks.paymentCalls.push({ ...params });
        if (mocks.paymentGate) await mocks.paymentGate.promise;
        if (mocks.paymentError) throw mocks.paymentError;
        const page = (params.page as number) ?? 1;
        const size = (params.pageSize as number) ?? 50;
        const filtered = mocks.payments
          .filter((p) => p.unitId === params.unitId)
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        const start = (page - 1) * size;
        return { items: filtered.slice(start, start + size), count: filtered.length };
      },
    }),
}));

type PermissionsProps = {
  canReadContracts: boolean;
  canReadInvoices: boolean;
  canReadPayments: boolean;
};

const ALL_GRANTED: PermissionsProps = {
  canReadContracts: true,
  canReadInvoices: true,
  canReadPayments: true,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يصرف دورات React Query حتى تُحسم جميع الوعود المتاحة. */
async function flush(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** يركّب `UnitHistoryTabs` أو يعيد رسمه بصلاحيات محدثة داخل نفس الذاكرة الحقيقية. */
async function renderTabs(perms: PermissionsProps, unitId = UNIT_U): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <UnitHistoryTabs key={unitId} unitId={unitId} {...perms} />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

/** يضغط زراً بالنص الدقيق وينتظر استقرار العرض. */
async function clickButton(label: string): Promise<void> {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`Button "${label}" not found`);
  await act(async () => btn.click());
  await flush();
}

/** ينشّط تبويب Radix عبر `mousedown` كما يتطلب مكوّن التبويب. */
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

/** يعيد نصوص عمود الكود للصفوف المعروضة حالياً في الجدول النشط. */
function visibleCodes(): string[] {
  return [...container.querySelectorAll("tbody tr")].map(
    (tr) => tr.querySelector("td")?.textContent?.trim() ?? "",
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: LONG_STALE_MS, retry: false } },
  });
  mocks.contracts = [
    ...seedContracts(UNIT_U, 130, { prefix: "CNT-OLD" }),
    ...seedContracts(UNIT_U, 110, { archived: true, prefix: "ARC-OLD" }),
    ...seedContracts(UNIT_V, 60, { prefix: "CNT-V" }),
  ];
  mocks.invoices = [...seedInvoices(UNIT_U, 110, "INV-OLD"), ...seedInvoices(UNIT_V, 60, "INV-V")];
  mocks.payments = [...seedPayments(UNIT_U, 110, "PAY-OLD"), ...seedPayments(UNIT_V, 60, "PAY-V")];
  mocks.contractCalls = [];
  mocks.invoiceCalls = [];
  mocks.paymentCalls = [];
  mocks.contractGate = null;
  mocks.invoiceGate = null;
  mocks.paymentGate = null;
  mocks.contractError = null;
  mocks.invoiceError = null;
  mocks.paymentError = null;
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("Issue #45 T003: selective eviction and regrant for UnitHistoryTabs", () => {
  it("contracts archived page 2: evicts current and archived, keeps unrelated keys, refetches fresh on regrant", async () => {
    const assertSentinels = seedSentinels(queryClient, [
      [contractKey({ unitId: UNIT_U, archiveMode: "all", pageSize: PAGE_SIZE }), SENTINEL],
      [contractKey({ unitId: UNIT_V, archiveMode: "archived", pageSize: PAGE_SIZE }), SENTINEL],
      [contractKey({ unitId: UNIT_U, state: "active", pageSize: 1 }), SENTINEL],
      [
        [
          "contracts",
          "export",
          {
            search: "",
            state: undefined,
            tenantId: undefined,
            unitId: UNIT_U,
            archiveMode: "current",
          },
        ],
        { ...SENTINEL, truncated: false },
      ],
      [invoiceKey({ lineUnitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
      [unitPaymentKey({ unitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
    ]);

    await renderTabs(ALL_GRANTED);
    await clickButton(dictionaries.en["archive.view.archived"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("ARC-OLD-")).toBe(true);

    const archP2Key = contractKey({
      unitId: UNIT_U,
      archiveMode: "archived",
      page: 2,
      pageSize: PAGE_SIZE,
    });
    const currP1Key = contractKey({
      unitId: UNIT_U,
      archiveMode: "current",
      page: 1,
      pageSize: PAGE_SIZE,
    });

    await renderTabs({ ...ALL_GRANTED, canReadContracts: false });
    expect(container.textContent).toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain("ARC-OLD-");
    expect(container.textContent).not.toContain("2 / 3");
    expect(queryClient.getQueryData(archP2Key)).toBeUndefined();
    expect(queryClient.getQueryData(currP1Key)).toBeUndefined();
    assertSentinels();

    // تقليص المؤرشفة إلى 80 صفاً: تبقى الصفحة الثانية صالحة (2 / 2)
    mocks.contracts = [
      ...seedContracts(UNIT_U, 130, { prefix: "CNT-FRESH" }),
      ...seedContracts(UNIT_U, 80, { archived: true, prefix: "ARC-FRESH" }),
    ];
    const gate = createDeferred();
    mocks.contractGate = gate;
    const callsBefore = mocks.contractCalls.length;

    await renderTabs(ALL_GRANTED);
    expect(mocks.contractCalls.length).toBeGreaterThan(callsBefore);
    expect(queryClient.getQueryData(archP2Key)).toBeUndefined();
    expect(container.textContent).not.toContain("ARC-OLD-");
    expect(container.textContent).not.toContain("2 / 3");

    gate.resolve();
    mocks.contractGate = null;
    await flush();

    expect(container.textContent).toContain("2 / 2");
    expect(visibleCodes()[0]?.startsWith("ARC-FRESH-")).toBe(true);
    expect(container.textContent).not.toContain("ARC-OLD-");
  });

  it("contracts page 2 out-of-range after revoke: hides old data on regrant failure, then corrects to page 1 on retry", async () => {
    await renderTabs(ALL_GRANTED);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("CNT-OLD-")).toBe(true);

    const currP2Key = contractKey({
      unitId: UNIT_U,
      archiveMode: "current",
      page: 2,
      pageSize: PAGE_SIZE,
    });
    await renderTabs({ ...ALL_GRANTED, canReadContracts: false });
    expect(queryClient.getQueryData(currP2Key)).toBeUndefined();

    mocks.contracts = seedContracts(UNIT_U, 40, { prefix: "CNT-FRESH" });
    mocks.contractError = new Error("contracts regrant failed");
    await renderTabs(ALL_GRANTED);
    expect(container.textContent).toContain(dictionaries.en["common.retry"]);
    expect(container.textContent).not.toContain("CNT-OLD-");
    expect(container.textContent).not.toContain("2 / 3");
    expect(queryClient.getQueryData(currP2Key)).toBeUndefined();

    mocks.contractError = null;
    await clickButton(dictionaries.en["common.retry"]);
    expect(container.textContent).toContain("1 / 1");
    expect(visibleCodes()[0]?.startsWith("CNT-FRESH-")).toBe(true);
  });

  it("invoices page 2: preserves direct unitId, alternate sort and fetchAll keys, hides stale data on pending/error, corrects page", async () => {
    const assertSentinels = seedSentinels(queryClient, [
      [invoiceKey({ unitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
      [
        invoiceKey({
          lineUnitId: UNIT_U,
          pageSize: PAGE_SIZE,
          sortField: "period_year",
          sortAsc: true,
        }),
        SENTINEL,
      ],
      [invoiceKey({ lineUnitId: UNIT_U, fetchAll: true, pageSize: PAGE_SIZE }), SENTINEL],
      [invoiceKey({ lineUnitId: UNIT_V, pageSize: PAGE_SIZE }), SENTINEL],
      [contractKey({ unitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
      [unitPaymentKey({ unitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
    ]);

    await renderTabs(ALL_GRANTED);
    await openTab(dictionaries.en["invoices.title"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("INV-OLD-")).toBe(true);

    const invP2Key = invoiceKey({ lineUnitId: UNIT_U, page: 2, pageSize: PAGE_SIZE });
    const invP1Key = invoiceKey({ lineUnitId: UNIT_U, page: 1, pageSize: PAGE_SIZE });

    await renderTabs({ ...ALL_GRANTED, canReadInvoices: false });
    expect(container.textContent).toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain("INV-OLD-");
    expect(container.textContent).not.toContain("2 / 3");
    expect(queryClient.getQueryData(invP2Key)).toBeUndefined();
    expect(queryClient.getQueryData(invP1Key)).toBeUndefined();
    assertSentinels();

    mocks.invoices = seedInvoices(UNIT_U, 40, "INV-FRESH");
    const gate = createDeferred();
    mocks.invoiceGate = gate;
    mocks.invoiceError = new Error("invoices regrant failed");
    const callsBefore = mocks.invoiceCalls.length;

    await renderTabs(ALL_GRANTED);
    expect(mocks.invoiceCalls.length).toBeGreaterThan(callsBefore);
    expect(queryClient.getQueryData(invP2Key)).toBeUndefined();
    expect(container.textContent).not.toContain("INV-OLD-");
    expect(container.textContent).not.toContain("2 / 3");

    gate.resolve();
    mocks.invoiceGate = null;
    await flush();

    expect(container.textContent).toContain(dictionaries.en["common.retry"]);
    expect(container.textContent).not.toContain("INV-OLD-");
    expect(container.textContent).not.toContain("2 / 3");
    expect(queryClient.getQueryData(invP2Key)).toBeUndefined();

    mocks.invoiceError = null;
    await clickButton(dictionaries.en["common.retry"]);
    expect(container.textContent).toContain("1 / 1");
    expect(visibleCodes()[0]?.startsWith("INV-FRESH-")).toBe(true);
  });

  it("payments page 2: preserves general payments and unrelated keys, stays valid on shrink, refetches fresh", async () => {
    const assertSentinels = seedSentinels(queryClient, [
      [["payments", { page: 1, pageSize: PAGE_SIZE }], SENTINEL],
      [unitPaymentKey({ unitId: UNIT_V, pageSize: PAGE_SIZE }), SENTINEL],
      [contractKey({ unitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
      [invoiceKey({ lineUnitId: UNIT_U, pageSize: PAGE_SIZE }), SENTINEL],
    ]);

    await renderTabs(ALL_GRANTED);
    await openTab(dictionaries.en["payments.title"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("PAY-OLD-")).toBe(true);

    const payP2Key = unitPaymentKey({ unitId: UNIT_U, page: 2, pageSize: PAGE_SIZE });
    const payP1Key = unitPaymentKey({ unitId: UNIT_U, page: 1, pageSize: PAGE_SIZE });

    await renderTabs({ ...ALL_GRANTED, canReadPayments: false });
    expect(container.textContent).toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain("PAY-OLD-");
    expect(container.textContent).not.toContain("2 / 3");
    expect(queryClient.getQueryData(payP2Key)).toBeUndefined();
    expect(queryClient.getQueryData(payP1Key)).toBeUndefined();
    assertSentinels();

    mocks.payments = seedPayments(UNIT_U, 80, "PAY-FRESH");
    const gate = createDeferred();
    mocks.paymentGate = gate;
    const callsBefore = mocks.paymentCalls.length;

    await renderTabs(ALL_GRANTED);
    expect(mocks.paymentCalls.length).toBeGreaterThan(callsBefore);
    expect(queryClient.getQueryData(payP2Key)).toBeUndefined();
    expect(container.textContent).not.toContain("PAY-OLD-");
    expect(container.textContent).not.toContain("2 / 3");

    gate.resolve();
    mocks.paymentGate = null;
    await flush();

    expect(container.textContent).toContain("2 / 2");
    expect(visibleCodes()[0]?.startsWith("PAY-FRESH-")).toBe(true);
  });

  it("inactive tabs evicted on revoke do not refetch on regrant until opened", async () => {
    await renderTabs(ALL_GRANTED);
    await openTab(dictionaries.en["invoices.title"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");

    await openTab(dictionaries.en["payments.title"]);
    await clickButton(dictionaries.en["common.next"]);
    expect(container.textContent).toContain("2 / 3");

    // العودة لتبويب العقود كي تصبح الفواتير والدفعات خاملتَين
    await openTab(dictionaries.en["contracts.title"]);
    const invP2Key = invoiceKey({ lineUnitId: UNIT_U, page: 2, pageSize: PAGE_SIZE });
    const payP2Key = unitPaymentKey({ unitId: UNIT_U, page: 2, pageSize: PAGE_SIZE });
    const invoiceCallsBefore = mocks.invoiceCalls.length;
    const paymentCallsBefore = mocks.paymentCalls.length;

    await renderTabs({ canReadContracts: true, canReadInvoices: false, canReadPayments: false });
    expect(queryClient.getQueryData(invP2Key)).toBeUndefined();
    expect(queryClient.getQueryData(payP2Key)).toBeUndefined();

    // إعادة المنح أثناء الخمول: لا طلب جلب جديد قبل فتح التبويب
    mocks.invoices = seedInvoices(UNIT_U, 80, "INV-FRESH");
    mocks.payments = seedPayments(UNIT_U, 40, "PAY-FRESH");
    await renderTabs(ALL_GRANTED);
    expect(mocks.invoiceCalls.length).toBe(invoiceCallsBefore);
    expect(mocks.paymentCalls.length).toBe(paymentCallsBefore);

    await openTab(dictionaries.en["invoices.title"]);
    expect(mocks.invoiceCalls.length).toBe(invoiceCallsBefore + 1);
    expect(container.textContent).toContain("2 / 2");
    expect(visibleCodes()[0]?.startsWith("INV-FRESH-")).toBe(true);

    await openTab(dictionaries.en["payments.title"]);
    expect(mocks.paymentCalls.length).toBeGreaterThan(paymentCallsBefore);
    expect(container.textContent).toContain("1 / 1");
    expect(visibleCodes()[0]?.startsWith("PAY-FRESH-")).toBe(true);
  });
});
