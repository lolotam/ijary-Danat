/**
 * @vitest-environment jsdom
 *
 * اختبارات ارتداد الجولة الأولى لاسترداد استعلامات سجل الوحدة (PR #44 · Round 1).
 *
 * تغطي ثلاثة عيوب حُدّدت في المراجعة:
 * 1. رفض العدّ الدقيق المفقود أو غير الصالح في المسار العادي (غير `416`) لجميع الخطّافات.
 * 2. رفض `416` في مسارات الجلب الكامل (`fetchAll` / `fetchContractExport`) بلا لقطة ممزقة أو `HEAD`.
 * 3. بقاء فشل تحميل العلاقات بعد استرداد `416` غير قابل لإعادة المحاولة لمنع مضاعفة الطلبات.
 */
import { act, createElement } from "react";
import { QueryClient, QueryClientProvider, type UseQueryResult } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { shouldRetryQuery } from "@/lib/queryRetry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RecordedCall = {
  kind: "from" | "rpc";
  target: string;
  args?: unknown;
  selectOptions?: Record<string, unknown>;
  rangeArgs: [number, number] | null;
};

type QueryResult<T = unknown> = {
  data: T;
  error: { code: string; message: string; status?: number } | null;
  count: number | null;
  status?: number;
};

const mocks = vi.hoisted(() => ({
  calls: [] as RecordedCall[],
  invoiceRespond: null as
    | ((call: RecordedCall) => QueryResult<Record<string, unknown>[] | null>)
    | null,
  contractRespond: null as
    | ((call: RecordedCall) => QueryResult<Record<string, unknown>[] | null>)
    | null,
  rpcRespond: null as
    | ((call: RecordedCall) => QueryResult<Record<string, unknown>[] | null>)
    | null,
  loadInvoicesWithRelations: vi.fn(
    async (_client: unknown, rows: Record<string, unknown>[]) => rows,
  ),
  fetchContractListRelations: vi.fn(async (_ids: string[]) => ({
    tenants: [],
    units: [],
    properties: [],
    contractUnits: [],
    concessions: [],
    brandByContract: new Map(),
    overdueContractIds: new Set<string>(),
  })),
}));

/** يبني مُنشئ استعلام متسلسل يسجّل خيارات `select` والنطاق للتحقق من عدد طلبات `GET` و`HEAD`. */
function makeBuilder(
  call: RecordedCall,
  respond: () => QueryResult<Record<string, unknown>[] | null>,
) {
  const builder: Record<string, unknown> = {};
  builder.select = (_columns: string, options?: Record<string, unknown>) => {
    call.selectOptions = options;
    return builder;
  };
  builder.order = () => builder;
  builder.range = (from: number, to: number) => {
    call.rangeArgs = [from, to];
    return builder;
  };
  for (const method of ["eq", "in", "is", "not", "or", "ilike", "gte", "lte", "limit"]) {
    builder[method] = () => builder;
  }
  builder.retry = () => builder;
  builder.then = (
    onFulfilled?: (v: QueryResult<Record<string, unknown>[] | null>) => unknown,
    onRejected?: (e: unknown) => unknown,
  ) => Promise.resolve(respond()).then(onFulfilled, onRejected);
  return builder;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const call: RecordedCall = {
        kind: "from",
        target: table,
        rangeArgs: null,
      };
      mocks.calls.push(call);
      if (table === "invoices") {
        return makeBuilder(call, () =>
          mocks.invoiceRespond ? mocks.invoiceRespond(call) : { data: [], error: null, count: 0 },
        );
      }
      if (table === "contracts") {
        return makeBuilder(call, () =>
          mocks.contractRespond ? mocks.contractRespond(call) : { data: [], error: null, count: 0 },
        );
      }
      return makeBuilder(call, () => ({ data: [], error: null, count: 0 }));
    },
    rpc: (name: string, args: unknown, options?: Record<string, unknown>) => {
      const call: RecordedCall = {
        kind: "rpc",
        target: name,
        args,
        selectOptions: options,
        rangeArgs: null,
      };
      mocks.calls.push(call);
      return makeBuilder(call, () =>
        mocks.rpcRespond ? mocks.rpcRespond(call) : { data: [], error: null, count: 0 },
      );
    },
  },
}));

vi.mock("@/lib/invoiceRelations", () => ({
  loadInvoicesWithRelations: mocks.loadInvoicesWithRelations,
  resolveUnitIdsByInvoice: vi.fn(async () => new Map()),
}));
vi.mock("@/hooks/listRelations", () => ({
  fetchContractListRelations: mocks.fetchContractListRelations,
}));

const { useInvoices } = await import("@/hooks/useInvoices");
const { fetchContractExport, useContracts } = await import("@/hooks/useContracts");
const { useUnitPayments } = await import("@/hooks/useUnitPayments");

const UNIT_U = "11111111-1111-4111-8111-111111111111";
const RANGE_MISS: QueryResult<null> = {
  data: null,
  error: { code: "PGRST103", message: "Requested range not satisfiable", status: 416 },
  count: null,
  status: 416,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب أي خطّاف استعلام داخل `QueryClient` حقيقي وينتظر انتهاء جميع المحاولات. */
async function runHook<T>(
  hookFn: () => UseQueryResult<T>,
  client: QueryClient = queryClient,
): Promise<UseQueryResult<T>> {
  let latest!: UseQueryResult<T>;
  /** مكوّن اختبار يلتقط آخر حالة يعيدها الخطّاف. */
  function Probe() {
    latest = hookFn();
    return null;
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
  });
  for (let i = 0; i < 40 && (latest.isPending || latest.isFetching); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return latest;
}

/** يفكّ تركيب آخر شجرة React بين حالات الاختبار داخل نفس `it`. */
function cleanupMount(): void {
  if (root) {
    act(() => root.unmount());
    root = undefined as unknown as Root;
  }
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
}

/** يبني عدداً محدداً من الصفوف الوهمية لمحاكاة دفعات الجلب الكامل. */
function makeRows(prefix: string, size: number): Record<string, unknown>[] {
  return Array.from({ length: size }, (_, i) => ({
    id: `${prefix}-${i}`,
    code: `${prefix.toUpperCase()}-${String(i).padStart(4, "0")}`,
    tenant_id: `t-${i}`,
    created_at: "2026-01-01T00:00:00Z",
  }));
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.calls = [];
  mocks.invoiceRespond = null;
  mocks.contractRespond = null;
  mocks.rpcRespond = null;
  mocks.loadInvoicesWithRelations.mockReset();
  mocks.loadInvoicesWithRelations.mockImplementation(
    async (_client: unknown, rows: Record<string, unknown>[]) => rows,
  );
  mocks.fetchContractListRelations.mockReset();
  mocks.fetchContractListRelations.mockImplementation(async () => ({
    tenants: [],
    units: [],
    properties: [],
    contractUnits: [],
    concessions: [],
    brandByContract: new Map(),
    overdueContractIds: new Set<string>(),
  }));
});

afterEach(() => {
  cleanupMount();
  queryClient.clear();
  document.body.replaceChildren();
});

describe("Round 1 Finding 1: invalid exact count on normal paged path", () => {
  const invalidCounts: Array<{ label: string; count: number | null }> = [
    { label: "null", count: null },
    { label: "negative (-1)", count: -1 },
    { label: "fractional (1.5)", count: 1.5 },
    { label: "less than from + data.length (0)", count: 0 },
  ];

  for (const { label, count } of invalidCounts) {
    it(`rejects count=${label} on useUnitPayments`, async () => {
      mocks.rpcRespond = () => ({ data: [{ id: "p-1", amount: 100 }], error: null, count });
      const res = await runHook(() => useUnitPayments({ unitId: UNIT_U, page: 1, pageSize: 50 }));
      expect(res.isError).toBe(true);
    });

    it(`rejects count=${label} on useInvoices (lineUnitId)`, async () => {
      mocks.invoiceRespond = () => ({
        data: [{ id: "inv-1", code: "INV-1", invoice_items: [{ unit_id: UNIT_U }] }],
        error: null,
        count,
      });
      const res = await runHook(() => useInvoices({ lineUnitId: UNIT_U, page: 1, pageSize: 50 }));
      expect(res.isError).toBe(true);
    });

    it(`rejects count=${label} on useContracts (unitId)`, async () => {
      mocks.contractRespond = () => ({
        data: [
          { id: "c-1", code: "CNT-1", tenant_id: "t-1", contract_units: [{ unit_id: UNIT_U }] },
        ],
        error: null,
        count,
      });
      const res = await runHook(() => useContracts({ unitId: UNIT_U, page: 1, pageSize: 50 }));
      expect(res.isError).toBe(true);
    });
  }

  const page2Cases = [
    {
      label: "useUnitPayments",
      target: "unit_payments",
      setup: (respond: () => QueryResult<Record<string, unknown>[] | null>) => {
        mocks.rpcRespond = respond;
      },
      usePage: () => useUnitPayments({ unitId: UNIT_U, page: 2, pageSize: 50 }),
      row: { id: "p-1", amount: 100 },
    },
    {
      label: "useInvoices (lineUnitId)",
      target: "invoices",
      setup: (respond: () => QueryResult<Record<string, unknown>[] | null>) => {
        mocks.invoiceRespond = respond;
      },
      usePage: () => useInvoices({ lineUnitId: UNIT_U, page: 2, pageSize: 50 }),
      row: { id: "inv-1", code: "INV-1", invoice_items: [{ unit_id: UNIT_U }] },
    },
    {
      label: "useContracts (unitId)",
      target: "contracts",
      setup: (respond: () => QueryResult<Record<string, unknown>[] | null>) => {
        mocks.contractRespond = respond;
      },
      usePage: () => useContracts({ unitId: UNIT_U, page: 2, pageSize: 50 }),
      row: { id: "c-1", code: "CNT-1", tenant_id: "t-1", contract_units: [{ unit_id: UNIT_U }] },
    },
  ];

  it.each(page2Cases)(
    "rejects 1 row with count=10 on page 2 [50, 99] without HEAD for $label",
    async ({ target, setup, usePage, row }) => {
      setup(() => ({ data: [row], error: null, count: 10 }));
      const res = await runHook<{ items: unknown[]; count: number }>(usePage);
      const calls = mocks.calls.filter((c) => c.target === target);
      const headCalls = calls.filter((c) => c.selectOptions?.head);
      const rangedCalls = calls.filter((c) => !c.selectOptions?.head);

      expect(res.isError).toBe(true);
      expect(res.error).toBeInstanceOf(Error);
      expect((res.error as Error).message).toBe(
        "Missing or inconsistent exact count in paged query response",
      );
      expect(rangedCalls[0]?.rangeArgs).toEqual([50, 99]);
      expect(headCalls).toHaveLength(0);
      expect(mocks.loadInvoicesWithRelations).not.toHaveBeenCalled();
      expect(mocks.fetchContractListRelations).not.toHaveBeenCalled();
    },
  );

  it.each(page2Cases)(
    "accepts empty page with count=40 on page 2 [50, 99] without HEAD for $label",
    async ({ target, setup, usePage }) => {
      setup(() => ({ data: [], error: null, count: 40 }));
      const res = await runHook<{ items: unknown[]; count: number }>(usePage);
      const calls = mocks.calls.filter((c) => c.target === target);
      const headCalls = calls.filter((c) => c.selectOptions?.head);
      const rangedCalls = calls.filter((c) => !c.selectOptions?.head);

      expect(res.isSuccess).toBe(true);
      expect(res.data).toEqual({ items: [], count: 40 });
      expect(rangedCalls[0]?.rangeArgs).toEqual([50, 99]);
      expect(headCalls).toHaveLength(0);
    },
  );
});

describe("Round 1 Finding 2: 416 on fetchAll/export must reject without head recovery", () => {
  it("rejects useInvoices({ lineUnitId, fetchAll: true }) on chunk 2 HTTP 416 without issuing head", async () => {
    const chunk1 = makeRows("inv", 500);
    mocks.invoiceRespond = (call) => {
      if (call.selectOptions?.head) return { data: null, error: null, count: 499 };
      if (call.rangeArgs?.[0] === 0) return { data: chunk1, error: null, count: 501 };
      return RANGE_MISS;
    };

    const res = await runHook(() => useInvoices({ lineUnitId: UNIT_U, fetchAll: true }));
    expect(res.isError).toBe(true);
    const headCalls = mocks.calls.filter((c) => c.target === "invoices" && c.selectOptions?.head);
    expect(headCalls).toHaveLength(0);
  });

  it("rejects fetchContractExport({ unitId }) on chunk 2 HTTP 416 without issuing head", async () => {
    const chunk1 = makeRows("cnt", 500);
    mocks.contractRespond = (call) => {
      if (call.selectOptions?.head) return { data: null, error: null, count: 499 };
      if (call.rangeArgs?.[0] === 0) return { data: chunk1, error: null, count: 501 };
      return RANGE_MISS;
    };

    await expect(fetchContractExport({ unitId: UNIT_U })).rejects.toThrow();
    const headCalls = mocks.calls.filter((c) => c.target === "contracts" && c.selectOptions?.head);
    expect(headCalls).toHaveLength(0);
  });
});

describe("Round 1 Finding 6: relation-loading failure after 416 recovery stays non-retryable", () => {
  it("does not retry useContracts after 416 -> HEAD -> GET when fetchContractListRelations fails", async () => {
    const retryClient = new QueryClient({
      defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
    });
    let getCount = 0;
    mocks.contractRespond = (call) => {
      if (call.selectOptions?.head) return { data: null, error: null, count: 60 };
      getCount += 1;
      if (getCount === 1) return RANGE_MISS;
      return {
        data: [
          { id: "c-rec", code: "CNT-REC", tenant_id: "t-1", contract_units: [{ unit_id: UNIT_U }] },
        ],
        error: null,
        count: 60,
      };
    };
    mocks.fetchContractListRelations.mockRejectedValue({ status: 503, message: "unavailable" });

    const res = await runHook(
      () => useContracts({ unitId: UNIT_U, page: 2, pageSize: 50 }),
      retryClient,
    );

    const contractCalls = mocks.calls.filter((c) => c.target === "contracts");
    const rangedGets = contractCalls.filter((c) => !c.selectOptions?.head);
    const headCalls = contractCalls.filter((c) => c.selectOptions?.head);

    expect(res.isError).toBe(true);
    expect(shouldRetryQuery(0, res.error)).toBe(false);
    expect(rangedGets).toHaveLength(2);
    expect(headCalls).toHaveLength(1);
    retryClient.clear();
  });

  it("does not retry useInvoices after 416 -> HEAD -> GET when loadInvoicesWithRelations fails", async () => {
    const retryClient = new QueryClient({
      defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
    });
    let getCount = 0;
    mocks.invoiceRespond = (call) => {
      if (call.selectOptions?.head) return { data: null, error: null, count: 60 };
      getCount += 1;
      if (getCount === 1) return RANGE_MISS;
      return {
        data: [{ id: "inv-rec", code: "INV-REC", invoice_items: [{ unit_id: UNIT_U }] }],
        error: null,
        count: 60,
      };
    };
    mocks.loadInvoicesWithRelations.mockRejectedValue({ status: 503, message: "unavailable" });

    const res = await runHook(
      () => useInvoices({ lineUnitId: UNIT_U, page: 2, pageSize: 50 }),
      retryClient,
    );

    const invoiceCalls = mocks.calls.filter((c) => c.target === "invoices");
    const rangedGets = invoiceCalls.filter((c) => !c.selectOptions?.head);
    const headCalls = invoiceCalls.filter((c) => c.selectOptions?.head);

    expect(res.isError).toBe(true);
    expect(shouldRetryQuery(0, res.error)).toBe(false);
    expect(rangedGets).toHaveLength(2);
    expect(headCalls).toHaveLength(1);
    retryClient.clear();
  });
});

/**
 * متابعة #46: استرداد HTTP 416 / PGRST103 مخصّص لسجل فواتير بنود الوحدة المرقّم
 * وحده لأنه يصحّح رقم الصفحة المعروض للمستخدم. في القائمة العامة — بلا مرشّح
 * وحدة أو مع `unitId` المباشر — يجب أن يبقى خطأ النطاق مرئياً كما هو حتى لا
 * تُعرض صفحة غير متاحة وكأنها خالية ناجحة أو يُصدر طلب `HEAD` غير مقصود.
 */
describe("Issue #46: useInvoices page 2 without lineUnitId must not recover HTTP 416", () => {
  it.each([
    { label: "general list", params: { page: 2, pageSize: 10 } },
    { label: "direct unitId filter", params: { unitId: UNIT_U, page: 2, pageSize: 10 } },
  ])("rejects 416/PGRST103 on $label without issuing head", async ({ params }) => {
    mocks.invoiceRespond = (call) => {
      if (call.selectOptions?.head) return { data: null, error: null, count: 8 };
      return RANGE_MISS;
    };

    const res = await runHook(() => useInvoices(params));

    const invoiceCalls = mocks.calls.filter((c) => c.target === "invoices");
    const headCalls = invoiceCalls.filter((c) => c.selectOptions?.head);

    expect(res.isError).toBe(true);
    expect(res.error).toMatchObject({ code: "PGRST103" });
    expect(res.data).toBeUndefined();
    expect(headCalls).toHaveLength(0);
    expect(invoiceCalls).toHaveLength(1);
  });
});
