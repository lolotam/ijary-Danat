/**
 * @vitest-environment jsdom
 *
 * اختبارات سحب إذن القراءة واستعادته في تبويبات سجل الوحدة (#45 · T003)
 * بالخطّافات الحقيقية ومحاكاة حدّ Supabase وترتيب `range` (`[50,99]` ثم `[0,49]`).
 */
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UNIT_U = "unit-u-1111";
const UNIT_V = "unit-v-2222";
const PAGE_SIZE = 50;
const LONG_STALE_MS = 60_000;

type Deferred = { promise: Promise<void>; resolve: () => void };
type QueryKey = readonly unknown[];
type RecordedCall = {
  target: string;
  args?: unknown;
  head: boolean;
  rangeArgs: [number, number] | null;
  filters: Array<{ method: string; args: unknown[] }>;
};
type PostgrestResult = {
  data: Record<string, unknown>[] | null;
  error: { code: string; message: string; status?: number } | null;
  count: number | null;
  status?: number;
};
const RANGE_MISS: PostgrestResult = {
  data: null,
  error: { code: "PGRST103", message: "Range miss", status: 416 },
  count: null,
  status: 416,
};
/** ينشئ وعداً قابلاً للتحكم لاختبار حالة الانتظار أثناء إعادة منح الإذن. */
function createDeferred(): Deferred {
  let resolve!: () => void;
  return { promise: new Promise<void>((res) => (resolve = res)), resolve };
}

/** يبني صفوف العقود أو الفواتير أو الدفعات بترتيب حتمي لتمييز البيانات القديمة عن الجديدة. */
function seedRows(
  kind: "contracts" | "invoices" | "payments",
  unitId: string,
  count: number,
  prefix: string,
  archived = false,
): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => {
    const seq = String(i).padStart(4, "0");
    const base = {
      id: `${kind[0]}-${unitId}-${archived ? "a" : "c"}-${seq}`,
      unitId,
      code: `${prefix}-${seq}`,
      created_at: "2025-01-01T12:00:00Z",
    };
    if (kind === "contracts") {
      return {
        ...base,
        state: archived ? "expired" : "draft",
        archived_at: archived ? "2026-06-01T00:00:00Z" : null,
        tenant_id: `t-${i}`,
        start_date: "2025-01-01",
        end_date: "2026-12-31",
        monthly_amount: 200 + i,
      };
    }
    return kind === "invoices"
      ? {
          ...base,
          period_year: 2025,
          period_month: (i % 12) + 1,
          state: "due",
          total: 300,
          balance: 150,
        }
      : {
          ...base,
          method: "cash",
          status: "confirmed",
          amount: 100 + i,
          payment_date: "2025-01-10",
        };
  });
}

/** يبني صفوف عقود تجريبية لوحدة محددة. */
const seedContracts = (u: string, n: number, archived = false, p = archived ? "ARC" : "CNT") =>
  seedRows("contracts", u, n, p, archived);
/** يبني صفوف فواتير تجريبية لوحدة محددة. */
const seedInvoices = (u: string, n: number, p = "INV") => seedRows("invoices", u, n, p);
/** يبني صفوف دفعات تجريبية لوحدة محددة. */
const seedPayments = (u: string, n: number, p = "PAY") => seedRows("payments", u, n, p);

const mocks = vi.hoisted(() => ({
  calls: [] as RecordedCall[],
  contracts: [] as Record<string, unknown>[],
  invoices: [] as Record<string, unknown>[],
  payments: [] as Record<string, unknown>[],
  gates: {} as Record<string, Deferred | null>,
  errors: {} as Record<string, Error | null>,
}));

/** يحسب شريحة PostgREST شاملة للحدّين، ويعيد `416` عند تجاوز النهاية. */
function slicePostgrest(
  rows: Record<string, unknown>[],
  call: RecordedCall,
  error: Error | null,
): PostgrestResult {
  if (error) return { data: null, error: { code: "500", message: error.message }, count: null };
  if (call.head) return { data: null, error: null, count: rows.length };
  const [from, to] = call.rangeArgs ?? [0, rows.length - 1];
  if (from > 0 && from >= rows.length) return RANGE_MISS;
  return { data: rows.slice(from, to + 1), error: null, count: rows.length };
}

/** يرشّح صفوف العقود أو الفواتير أو الدفعات حسب استعلام حدّ Supabase المسجّل. */
function resolveQuery(call: RecordedCall): PostgrestResult {
  /** يرتّب الصفوف تصاعدياً بالمعرّف لتثبيت حدود الصفحات بين الطلبات. */
  const byId = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    String(a.id) < String(b.id) ? -1 : 1;
  if (call.target === "contracts") {
    const unit = call.filters.find(
      (f) => f.method === "eq" && f.args[0] === "contract_units.unit_id",
    );
    const curr = call.filters.some((f) => f.method === "is" && f.args[0] === "archived_at");
    const arch = call.filters.some(
      (f) => f.method === "or" && String(f.args[0]).includes("archived_at.not.is.null"),
    );
    const rows = mocks.contracts
      .filter((c) => !unit || c.unitId === unit.args[1])
      .filter((c) => {
        const ended = Boolean(c.archived_at) || c.state === "expired" || c.state === "terminated";
        return curr ? !ended : arch ? ended : true;
      })
      .sort(byId);
    return slicePostgrest(rows, call, mocks.errors.contracts ?? null);
  }
  if (call.target === "invoices") {
    const line = call.filters.find(
      (f) => f.method === "in" && f.args[0] === "invoice_items.unit_id",
    );
    const ids = Array.isArray(line?.args[1]) ? (line.args[1] as string[]) : null;
    const rows = mocks.invoices.filter((r) => !ids || ids.includes(String(r.unitId))).sort(byId);
    return slicePostgrest(rows, call, mocks.errors.invoices ?? null);
  }
  const unitId = (call.args as { p_unit_id?: string } | undefined)?.p_unit_id;
  const rows = mocks.payments.filter((r) => !unitId || r.unitId === unitId).sort(byId);
  return slicePostgrest(rows, call, mocks.errors.unit_payments ?? null);
}

/** يبني مُنشئ استعلام متسلسل يحاكي حد Supabase ويسجّل `range` والمرشّحات. */
function makeBuilder(call: RecordedCall, target: string) {
  const tracked = target === "contracts" || target === "invoices" || target === "unit_payments";
  const b: Record<string, unknown> = {
    select: (_cols: string, opts?: { head?: boolean }) => (
      (call.head = call.head || Boolean(opts?.head)),
      b
    ),
    order: () => b,
    range: (from: number, to: number) => ((call.rangeArgs = [from, to]), b),
    then: (ok?: (v: PostgrestResult) => unknown, err?: (e: unknown) => unknown) => {
      /** ينفّذ الاستعلام المحاكى أو يعيد نتيجة فارغة للجدول غير المتتبَّع. */
      const run = () => (tracked ? resolveQuery(call) : { data: [], error: null, count: 0 });
      const gate = mocks.gates[target];
      return (gate ? gate.promise.then(run) : Promise.resolve(run())).then(ok, err);
    },
  };
  for (const method of ["eq", "in", "is", "not", "or", "ilike", "gte", "lte", "limit"]) {
    b[method] = (...args: unknown[]) => (call.filters.push({ method, args }), b);
  }
  return b;
}
/** ينشئ مسار محاكاة جدول أو RPC في حدّ Supabase ويعيده كـ builder متسلسل. */
function handleCall(target: string, args?: unknown, head = false) {
  const call: RecordedCall = { target, args, head, rangeArgs: null, filters: [] };
  mocks.calls.push(call);
  return makeBuilder(call, target);
}
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => handleCall(table),
    rpc: (name: string, args: unknown, opts?: { head?: boolean }) =>
      handleCall(name, args, Boolean(opts?.head)),
  },
}));

vi.mock("@/lib/invoiceRelations", () => ({
  loadInvoicesWithRelations: vi.fn(
    async (_client: unknown, rows: Record<string, unknown>[]) => rows,
  ),
  resolveUnitIdsByInvoice: vi.fn(async () => new Map()),
}));
vi.mock("@/hooks/listRelations", () => ({
  fetchContractListRelations: vi.fn(async () => ({
    tenants: [],
    units: [],
    properties: [],
    contractUnits: [],
    concessions: [],
    brandByContract: new Map(),
    overdueContractIds: new Set<string>(),
  })),
}));

const { UnitHistoryTabs } = await import("@/components/admin/unit-detail/UnitHistoryTabs");

type PermissionsProps = {
  canReadContracts: boolean;
  canReadInvoices: boolean;
  canReadPayments: boolean;
};

/** يجلب النص الإنجليزي الموافق لمفتاح الترجمة المستخدم في تأكيدات الاختبار. */
const t = (key: keyof typeof dictionaries.en) => dictionaries.en[key];
const ALL_GRANTED: PermissionsProps = {
  canReadContracts: true,
  canReadInvoices: true,
  canReadPayments: true,
};
const SENTINEL = { items: [{ id: "keep" }], count: 1 };

/** يزرع مفاتيح حارسة ويعيد دالة للتحقق من بقائها دون تغيير بعد الإخلاء. */
function seedSentinels(client: QueryClient, entries: Array<[QueryKey, unknown]>) {
  for (const [key, value] of entries) client.setQueryData(key, value);
  return () => {
    for (const [key, value] of entries) expect(client.getQueryData(key)).toEqual(value);
  };
}

/** يستخرج مفاتيح الذاكرة التي تحمل بيانات فعلية ومطابقة للشرط. */
function cachedDataKeys(client: QueryClient, predicate: (k: QueryKey) => boolean): QueryKey[] {
  return client
    .getQueryCache()
    .getAll()
    .filter((q) => q.state.data !== undefined && predicate(q.queryKey))
    .map((q) => q.queryKey);
}

/** يلتقط مفاتيح صفحة 2 وعينة من معلمات المفتاح الفعلي لاشتقاق الحراس. */
function capturePage2(predicate: (k: QueryKey) => boolean, minKeys = 2, paramsIdx = 1) {
  const keys = cachedDataKeys(queryClient, predicate);
  expect(keys.length).toBeGreaterThanOrEqual(minKeys);
  const p2Key = keys.find((k) => (k[paramsIdx] as Record<string, unknown>).page === 2)!;
  expect(p2Key).toBeDefined();
  return { keys, p2Key, sample: keys[0][paramsIdx] as Record<string, unknown> };
}

/** يعيد مصفوفة `range` لجميع طلبات البيانات النطاقية (دون `head`) لهدف محدد. */
function rangesOf(target: string, fromIndex = 0): Array<[number, number] | null> {
  return mocks.calls
    .slice(fromIndex)
    .filter((c) => c.target === target && !c.head)
    .map((c) => c.rangeArgs);
}

/** يتحقق من اختفاء النصوص القديمة والعدد السابق بعد السحب أو أثناء الانتظار/الفشل. */
function expectNoStale(prefix: string, pager = "2 / 3"): void {
  expect(container.textContent).not.toContain(prefix);
  expect(container.textContent).not.toContain(pager);
}

/** يتحقق أن كل مفتاح مخبّأ قبل السحب أصبح فارغاً في الذاكرة الحقيقية. */
function expectEvicted(keys: QueryKey[]): void {
  for (const key of keys) expect(queryClient.getQueryData(key)).toBeUndefined();
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يصرف دورات React Query حتى تُحسم جميع الوعود المتاحة. */
async function flush(ticks = 10): Promise<void> {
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
  mocks.calls = [];
  mocks.contracts = [
    ...seedContracts(UNIT_U, 130, false, "CNT-OLD"),
    ...seedContracts(UNIT_U, 110, true, "ARC-OLD"),
    ...seedContracts(UNIT_V, 60, false, "CNT-V"),
  ];
  mocks.invoices = [...seedInvoices(UNIT_U, 110, "INV-OLD"), ...seedInvoices(UNIT_V, 60, "INV-V")];
  mocks.payments = [...seedPayments(UNIT_U, 110, "PAY-OLD"), ...seedPayments(UNIT_V, 60, "PAY-V")];
  mocks.gates = {};
  mocks.errors = {};
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

/** يتحقق من سحب إذن تبويب نشط: لا جلب، رسالة منع، لا بيانات قديمة، وإخلاء المفاتيح. */
async function expectRevoked(
  perms: PermissionsProps,
  target: string,
  prefix: string,
  keys: QueryKey[],
): Promise<void> {
  const at = mocks.calls.length;
  await renderTabs(perms);
  expect(rangesOf(target, at)).toHaveLength(0);
  expect(container.textContent).toContain(t("common.notAuthorized"));
  expectNoStale(prefix);
  expectEvicted(keys);
}

/** يفتح صفحة 2 لتبويب محدد ويتحقق من وجود البادئة المتوقعة والترقيم `2 / 3`. */
async function goToPage2(prefix: string, tab?: keyof typeof dictionaries.en): Promise<void> {
  await renderTabs(ALL_GRANTED);
  if (tab) await openTab(t(tab));
  await clickButton(t("common.next"));
  expect(container.textContent).toContain("2 / 3");
  expect(visibleCodes()[0]?.startsWith(prefix)).toBe(true);
}

/** يتحقق من تسلسل إعادة المنح في حالة الانتظار ثم الحسم على صفحة صالحة أو رسالة إعادة المحاولة. */
async function regrantGated(
  target: string,
  p2Key: QueryKey,
  prefix: string,
  before: number,
  expectedPager: string,
  freshPrefix?: string,
) {
  await renderTabs(ALL_GRANTED);
  expect(rangesOf(target, before)).toEqual([[50, 99]]);
  expect(queryClient.getQueryData(p2Key)).toBeUndefined();
  expectNoStale(prefix);
  mocks.gates[target]?.resolve();
  mocks.gates[target] = null;
  await flush();
  if (freshPrefix) {
    expect(container.textContent).toContain(expectedPager);
    expect(visibleCodes()[0]?.startsWith(freshPrefix)).toBe(true);
    expect(container.textContent).not.toContain(prefix);
  } else {
    expect(container.textContent).toContain(t("common.retry"));
    expectNoStale(prefix);
    expect(queryClient.getQueryData(p2Key)).toBeUndefined();
  }
}

/** يضغط إعادة المحاولة ويتحقق أن طلبات `range` بعد إعادة المنح بدأت بـ `[50,99]` ثم `[0,49]`. */
async function retryAndExpectCorrected(target: string, before: number, freshPrefix: string) {
  mocks.errors[target] = null;
  await clickButton(t("common.retry"));
  expect(rangesOf(target, before)).toEqual([
    [50, 99],
    [50, 99],
    [0, 49],
  ]);
  expect(container.textContent).toContain("1 / 1");
  expect(visibleCodes()[0]?.startsWith(freshPrefix)).toBe(true);
}

describe("Issue #45 T003: selective eviction and regrant for UnitHistoryTabs", () => {
  it("contracts archived page 2: evicts current and archived, keeps unrelated keys, refetches [50,99] on regrant", async () => {
    await renderTabs(ALL_GRANTED);
    await clickButton(t("archive.view.archived"));
    await clickButton(t("common.next"));
    expect(container.textContent).toContain("2 / 3");
    expect(visibleCodes()[0]?.startsWith("ARC-OLD-")).toBe(true);
    const evictedKeys = cachedDataKeys(queryClient, (k) => k[0] === "contracts");
    expect(evictedKeys.length).toBeGreaterThanOrEqual(3);
    const sample = evictedKeys[0][1] as Record<string, unknown>;
    const archP2Key = evictedKeys.find((k) => {
      const p = k[1] as Record<string, unknown>;
      return p.archiveMode === "archived" && p.page === 2;
    })!;
    expect(archP2Key).toBeDefined();
    const exp = {
      search: "",
      state: undefined,
      tenantId: undefined,
      unitId: UNIT_U,
      archiveMode: "current",
    };
    const assertSentinels = seedSentinels(queryClient, [
      [["contracts", { ...sample, unitId: UNIT_U, archiveMode: "all", page: 1 }], SENTINEL],
      [["contracts", { ...sample, unitId: UNIT_V, archiveMode: "archived", page: 1 }], SENTINEL],
      [
        ["contracts", { ...sample, unitId: UNIT_U, state: "active", page: 1, pageSize: 1 }],
        SENTINEL,
      ],
      [["contracts", "export", exp], { ...SENTINEL, truncated: false }],
      [["invoices", { lineUnitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
      [["payments", "unit", { unitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
    ]);
    await expectRevoked(
      { ...ALL_GRANTED, canReadContracts: false },
      "contracts",
      "ARC-OLD-",
      evictedKeys,
    );
    assertSentinels();
    mocks.contracts = [
      ...seedContracts(UNIT_U, 130, false, "CNT-FRESH"),
      ...seedContracts(UNIT_U, 80, true, "ARC-FRESH"),
    ];
    mocks.gates.contracts = createDeferred();
    await regrantGated(
      "contracts",
      archP2Key,
      "ARC-OLD-",
      mocks.calls.length,
      "2 / 2",
      "ARC-FRESH-",
    );
  });

  it("contracts page 2 out-of-range after revoke: hides old data on failure, fetches [50,99] before correcting to [0,49]", async () => {
    await goToPage2("CNT-OLD-");
    const { keys: evictedKeys, p2Key: currP2Key } = capturePage2((k) => k[0] === "contracts");
    await expectRevoked(
      { ...ALL_GRANTED, canReadContracts: false },
      "contracts",
      "CNT-OLD-",
      evictedKeys,
    );
    mocks.contracts = seedContracts(UNIT_U, 40, false, "CNT-FRESH");
    mocks.errors.contracts = new Error("contracts regrant failed");
    const before = mocks.calls.length;
    await renderTabs(ALL_GRANTED);
    expect(rangesOf("contracts", before)).toEqual([[50, 99]]);
    expect(container.textContent).toContain(t("common.retry"));
    expectNoStale("CNT-OLD-");
    expect(queryClient.getQueryData(currP2Key)).toBeUndefined();
    await retryAndExpectCorrected("contracts", before, "CNT-FRESH-");
  });

  it("invoices page 2: keeps unrelated keys, hides stale data on pending/error, fetches [50,99] before correcting to [0,49]", async () => {
    await goToPage2("INV-OLD-", "invoices.title");
    const { keys: evictedKeys, p2Key: invP2Key, sample } = capturePage2((k) => k[0] === "invoices");
    const assertSentinels = seedSentinels(queryClient, [
      [["invoices", { ...sample, lineUnitId: undefined, unitId: UNIT_U, page: 1 }], SENTINEL],
      [["invoices", { ...sample, sortField: "period_year", sortAsc: true, page: 1 }], SENTINEL],
      [["invoices", { ...sample, fetchAll: true, page: 1 }], SENTINEL],
      [["invoices", { ...sample, lineUnitId: UNIT_V, page: 1 }], SENTINEL],
      [["contracts", { unitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
      [["payments", "unit", { unitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
    ]);
    await expectRevoked(
      { ...ALL_GRANTED, canReadInvoices: false },
      "invoices",
      "INV-OLD-",
      evictedKeys,
    );
    assertSentinels();
    mocks.invoices = seedInvoices(UNIT_U, 40, "INV-FRESH");
    mocks.gates.invoices = createDeferred();
    mocks.errors.invoices = new Error("invoices regrant failed");
    const before = mocks.calls.length;
    await regrantGated("invoices", invP2Key, "INV-OLD-", before, "1 / 1");
    await retryAndExpectCorrected("invoices", before, "INV-FRESH-");
  });

  it("payments page 2: preserves general payments and unrelated keys, refetches [50,99] on shrink", async () => {
    await goToPage2("PAY-OLD-", "payments.title");
    const {
      keys: evictedKeys,
      p2Key: payP2Key,
      sample,
    } = capturePage2((k) => k[0] === "payments" && k[1] === "unit", 2, 2);
    const assertSentinels = seedSentinels(queryClient, [
      [["payments", { page: 1, pageSize: PAGE_SIZE }], SENTINEL],
      [["payments", "unit", { ...sample, unitId: UNIT_V, page: 1 }], SENTINEL],
      [["contracts", { unitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
      [["invoices", { lineUnitId: UNIT_U, page: 1, pageSize: PAGE_SIZE }], SENTINEL],
    ]);
    await expectRevoked(
      { ...ALL_GRANTED, canReadPayments: false },
      "unit_payments",
      "PAY-OLD-",
      evictedKeys,
    );
    assertSentinels();
    mocks.payments = seedPayments(UNIT_U, 80, "PAY-FRESH");
    mocks.gates.unit_payments = createDeferred();
    await regrantGated(
      "unit_payments",
      payP2Key,
      "PAY-OLD-",
      mocks.calls.length,
      "2 / 2",
      "PAY-FRESH-",
    );
  });

  it("inactive tabs evicted on revoke do not refetch on regrant until opened, and keep [50,99] before [0,49]", async () => {
    await goToPage2("INV-OLD-", "invoices.title");
    await openTab(t("payments.title"));
    await clickButton(t("common.next"));
    expect(container.textContent).toContain("2 / 3");
    await openTab(t("contracts.title"));

    const invKeys = cachedDataKeys(queryClient, (k) => k[0] === "invoices");
    const payKeys = cachedDataKeys(queryClient, (k) => k[0] === "payments" && k[1] === "unit");
    expect(invKeys.length).toBeGreaterThanOrEqual(2);
    expect(payKeys.length).toBeGreaterThanOrEqual(2);

    const atRevoke = mocks.calls.length;
    await renderTabs({ canReadContracts: true, canReadInvoices: false, canReadPayments: false });
    expect(rangesOf("invoices", atRevoke)).toHaveLength(0);
    expect(rangesOf("unit_payments", atRevoke)).toHaveLength(0);
    expectEvicted([...invKeys, ...payKeys]);

    mocks.invoices = seedInvoices(UNIT_U, 80, "INV-FRESH");
    mocks.payments = seedPayments(UNIT_U, 40, "PAY-FRESH");
    const before = mocks.calls.length;
    await renderTabs(ALL_GRANTED);
    expect(rangesOf("invoices", before)).toHaveLength(0);
    expect(rangesOf("unit_payments", before)).toHaveLength(0);

    await openTab(t("invoices.title"));
    expect(rangesOf("invoices", before)).toEqual([[50, 99]]);
    expect(container.textContent).toContain("2 / 2");
    expect(visibleCodes()[0]?.startsWith("INV-FRESH-")).toBe(true);

    await openTab(t("payments.title"));
    expect(rangesOf("unit_payments", before)).toEqual([
      [50, 99],
      [0, 49],
    ]);
    expect(container.textContent).toContain("1 / 1");
    expect(visibleCodes()[0]?.startsWith("PAY-FRESH-")).toBe(true);
  });
});
