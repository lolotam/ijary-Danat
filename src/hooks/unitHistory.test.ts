/**
 * @vitest-environment jsdom
 *
 * اختبارات خطّافات سجل الوحدة (Spec 003 PR C · T303):
 * `useInvoices` مع `lineUnitId`، و`useContracts`/`useContractExport` مع `unitId`،
 * و`useUnitPayments` مع RPC `unit_payments` واسترداد أخطاء النطاق `PGRST103`.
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
  selectColumns?: string | null;
  selectOptions?: Record<string, unknown>;
  orders: Array<{ column: string; options?: Record<string, unknown> }>;
  rangeArgs: [number, number] | null;
  filters: Array<{ method: string; args: unknown[] }>;
};

type QueryResult<T = unknown> = {
  data: T;
  error: { code: string; message: string; status?: number } | null;
  count: number | null;
};

const mocks = vi.hoisted(() => ({
  calls: [] as RecordedCall[],
  propertyUnitIds: [] as string[],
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

/** يبني مُنشئ استعلام متسلسل يسجّل التحديد والترتيب والنطاق والمرشّحات للتحقّق منها. */
function makeBuilder(
  call: RecordedCall,
  respond: () => QueryResult<Record<string, unknown>[] | null>,
) {
  const builder: Record<string, unknown> = {};
  builder.select = (columns: string, options?: Record<string, unknown>) => {
    call.selectColumns = columns;
    call.selectOptions = options;
    return builder;
  };
  builder.order = (column: string, options?: Record<string, unknown>) => {
    call.orders.push({ column, options });
    return builder;
  };
  builder.range = (from: number, to: number) => {
    call.rangeArgs = [from, to];
    return builder;
  };
  for (const method of ["eq", "in", "is", "not", "or", "ilike", "gte", "lte", "limit"]) {
    builder[method] = (...args: unknown[]) => {
      call.filters.push({ method, args });
      return builder;
    };
  }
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
        orders: [],
        rangeArgs: null,
        filters: [],
      };
      mocks.calls.push(call);
      if (table === "units") {
        return makeBuilder(call, () => ({
          data: mocks.propertyUnitIds.map((id) => ({ id })),
          error: null,
          count: mocks.propertyUnitIds.length,
        }));
      }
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
        orders: [],
        rangeArgs: null,
        filters: [],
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
const { useContracts, useContractExport } = await import("@/hooks/useContracts");
const { useUnitPayments } = await import("@/hooks/useUnitPayments");

const UNIT_U = "11111111-1111-4111-8111-111111111111";
const UNIT_V = "22222222-2222-4222-8222-222222222222";
const PROP_X = "33333333-3333-4333-8333-333333333333";
const RANGE_MISS: QueryResult<null> = {
  data: null,
  error: { code: "PGRST103", message: "Requested range not satisfiable", status: 416 },
  count: null,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب أي خطّاف استعلام داخل `QueryClient` حقيقي وينتظر استقرار حالته. */
async function runHook<T>(
  hookFn: () => UseQueryResult<T>,
  client: QueryClient = queryClient,
): Promise<UseQueryResult<T>> {
  let latest!: UseQueryResult<T>;
  /** مكوّن اختبار بسيط يلتقط آخر نتيجة يُعيدها الخطّاف. */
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
  for (let i = 0; i < 20 && latest.isFetching; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return latest;
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.calls = [];
  mocks.propertyUnitIds = [];
  mocks.invoiceRespond = null;
  mocks.contractRespond = null;
  mocks.rpcRespond = null;
  mocks.loadInvoicesWithRelations.mockClear();
  mocks.fetchContractListRelations.mockClear();
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
});

describe("useInvoices lineUnitId filter (T303 · FR-C1)", () => {
  it("uses invoice_items!inner embed, strips embedded items, preserves order, and keeps direct unitId separate", async () => {
    mocks.invoiceRespond = () => ({
      data: [
        {
          id: "inv-cons",
          code: "INV-001",
          unit_id: null,
          invoice_items: [{ unit_id: UNIT_U }, { unit_id: UNIT_U }],
        },
      ],
      error: null,
      count: 51,
    });

    const res = await runHook(() =>
      useInvoices({ lineUnitId: UNIT_U, page: 2, pageSize: 50 } as Parameters<
        typeof useInvoices
      >[0]),
    );
    expect(res.isSuccess).toBe(true);
    expect(res.data).toEqual({
      items: [{ id: "inv-cons", code: "INV-001", unit_id: null }],
      count: 51,
    });

    const call = mocks.calls.find((c) => c.target === "invoices")!;
    expect(call.selectColumns).toBe("*, invoice_items!inner(unit_id)");
    expect(call.filters).toContainEqual({
      method: "in",
      args: ["invoice_items.unit_id", [UNIT_U]],
    });
    expect(call.orders).toEqual([
      { column: "created_at", options: { ascending: false } },
      { column: "code", options: { ascending: false } },
    ]);
    expect(call.rangeArgs).toEqual([50, 99]);

    const passedRows = mocks.loadInvoicesWithRelations.mock.calls[0]?.[1];
    expect(passedRows?.[0]).not.toHaveProperty("invoice_items");

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys[0]).toEqual(["invoices", expect.objectContaining({ lineUnitId: UNIT_U })]);
  });

  it("preserves direct unitId compatibility without embedding invoice_items", async () => {
    await runHook(() => useInvoices({ unitId: UNIT_U, page: 1, pageSize: 10 }));
    const call = mocks.calls.find((c) => c.target === "invoices")!;
    expect(call.selectColumns).toBe("*");
    expect(call.filters).toContainEqual({ method: "eq", args: ["unit_id", UNIT_U] });
  });

  it("intersects propertyId with lineUnitId and returns empty without querying invoices when disjoint", async () => {
    mocks.propertyUnitIds = [UNIT_V];
    const disjoint = await runHook(() =>
      useInvoices({ propertyId: PROP_X, lineUnitId: UNIT_U } as Parameters<typeof useInvoices>[0]),
    );
    expect(disjoint.data).toEqual({ items: [], count: 0 });
    expect(mocks.calls.some((c) => c.target === "invoices")).toBe(false);

    mocks.calls = [];
    mocks.propertyUnitIds = [UNIT_U, UNIT_V];
    await runHook(() =>
      useInvoices({ propertyId: PROP_X, lineUnitId: UNIT_U } as Parameters<typeof useInvoices>[0]),
    );
    const call = mocks.calls.find((c) => c.target === "invoices")!;
    expect(call.filters).toContainEqual({
      method: "in",
      args: ["invoice_items.unit_id", [UNIT_U]],
    });
  });

  it("recovers HTTP 416 / PGRST103 on page > 1 via head count query and rejects count null", async () => {
    mocks.invoiceRespond = (call) =>
      call.selectOptions?.head ? { data: null, error: null, count: 42 } : RANGE_MISS;

    const ok = await runHook(() =>
      useInvoices({ lineUnitId: UNIT_U, page: 2, pageSize: 50 } as Parameters<
        typeof useInvoices
      >[0]),
    );
    expect(ok.isSuccess).toBe(true);
    expect(ok.data).toEqual({ items: [], count: 42 });
    const head = mocks.calls.find((c) => c.target === "invoices" && c.selectOptions?.head);
    expect(head?.filters).toContainEqual({
      method: "in",
      args: ["invoice_items.unit_id", [UNIT_U]],
    });

    mocks.invoiceRespond = (call) =>
      call.selectOptions?.head ? { data: null, error: null, count: null } : RANGE_MISS;
    const bad = await runHook(
      () =>
        useInvoices({ lineUnitId: UNIT_U, page: 2, pageSize: 50 } as Parameters<
          typeof useInvoices
        >[0]),
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    );
    expect(bad.isError).toBe(true);
  });

  it("propagates errors without falling back to an unfiltered invoice query", async () => {
    mocks.invoiceRespond = () => ({
      data: null,
      error: { code: "42501", message: "forbidden" },
      count: null,
    });
    const res = await runHook(() =>
      useInvoices({ lineUnitId: UNIT_U } as Parameters<typeof useInvoices>[0]),
    );
    expect(res.isError).toBe(true);
    expect(mocks.calls.filter((c) => c.target === "invoices")).toHaveLength(1);
  });
});

describe("useContracts and useContractExport unitId filter (T303 · FR-C1)", () => {
  it("embeds contract_units!inner, strips it before relations, keeps archive filter and order", async () => {
    mocks.contractRespond = () => ({
      data: [{ id: "c-1", code: "CNT-1", tenant_id: "t-1", contract_units: [{ unit_id: UNIT_U }] }],
      error: null,
      count: 51,
    });
    const res = await runHook(() =>
      useContracts({ unitId: UNIT_U, archiveMode: "current", page: 2, pageSize: 50 } as Parameters<
        typeof useContracts
      >[0]),
    );
    expect(res.isSuccess).toBe(true);
    expect(res.data?.items[0]).not.toHaveProperty("contract_units");

    const call = mocks.calls.find((c) => c.target === "contracts")!;
    expect(call.selectColumns).toBe("*, contract_units!inner(unit_id)");
    expect(call.filters).toContainEqual({ method: "eq", args: ["contract_units.unit_id", UNIT_U] });
    expect(call.orders).toEqual([
      { column: "created_at", options: { ascending: false } },
      { column: "id", options: { ascending: true } },
    ]);
    expect(call.rangeArgs).toEqual([50, 99]);
    expect(mocks.fetchContractListRelations).toHaveBeenCalledWith(["c-1"]);
  });

  it("propagates unitId into useContractExport and recovers PGRST103 on page > 1", async () => {
    await runHook(() =>
      useContractExport({ unitId: UNIT_U, archiveMode: "archived" } as Parameters<
        typeof useContractExport
      >[0]),
    );
    const expCall = mocks.calls.find((c) => c.target === "contracts")!;
    expect(expCall.filters).toContainEqual({
      method: "eq",
      args: ["contract_units.unit_id", UNIT_U],
    });
    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys[0]).toEqual(["contracts", "export", expect.objectContaining({ unitId: UNIT_U })]);

    mocks.contractRespond = (call) =>
      call.selectOptions?.head ? { data: null, error: null, count: 12 } : RANGE_MISS;
    const recovered = await runHook(() =>
      useContracts({ unitId: UNIT_U, page: 2, pageSize: 50 } as Parameters<typeof useContracts>[0]),
    );
    expect(recovered.data).toEqual({ items: [], count: 12 });
  });
});

describe("useUnitPayments RPC hook (T303 · FR-C2, FR-X3)", () => {
  it("calls unit_payments RPC with exact count, deterministic order, range, and query key", async () => {
    mocks.rpcRespond = () => ({ data: [{ id: "p-1", amount: 100 }], error: null, count: 75 });
    const res = await runHook(() => useUnitPayments({ unitId: UNIT_U, page: 2, pageSize: 50 }));
    expect(res.isSuccess).toBe(true);
    expect(res.data).toEqual({ items: [{ id: "p-1", amount: 100 }], count: 75 });

    const call = mocks.calls.find((c) => c.kind === "rpc" && c.target === "unit_payments")!;
    expect(call.args).toEqual({ p_unit_id: UNIT_U });
    expect(call.selectOptions).toEqual({ count: "exact" });
    expect(call.orders).toEqual([
      { column: "created_at", options: { ascending: false } },
      { column: "id", options: { ascending: false } },
    ]);
    expect(call.rangeArgs).toEqual([50, 99]);

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys[0]).toEqual(["payments", "unit", { unitId: UNIT_U, page: 2, pageSize: 50 }]);
  });

  it("stays disabled when unitId is empty/null or enabled is false", async () => {
    await runHook(() => useUnitPayments({ unitId: null, page: 1, pageSize: 50 }));
    await runHook(() => useUnitPayments({ unitId: "", page: 1, pageSize: 50 }));
    await runHook(() => useUnitPayments({ unitId: UNIT_U, page: 1, pageSize: 50 }, false));
    expect(mocks.calls.filter((c) => c.kind === "rpc")).toHaveLength(0);
  });

  it("recovers PGRST103 via head count RPC, rejects count null, and marks recovery errors non-retryable", async () => {
    mocks.rpcRespond = (call) =>
      call.selectOptions?.head ? { data: null, error: null, count: 40 } : RANGE_MISS;
    const ok = await runHook(() => useUnitPayments({ unitId: UNIT_U, page: 2, pageSize: 50 }));
    expect(ok.data).toEqual({ items: [], count: 40 });

    const head = mocks.calls.find((c) => c.kind === "rpc" && c.selectOptions?.head);
    expect(head?.selectOptions).toEqual({ count: "exact", head: true });

    const retryClient = new QueryClient({
      defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
    });
    mocks.calls = [];
    mocks.rpcRespond = (call) =>
      call.selectOptions?.head ? { data: null, error: null, count: null } : RANGE_MISS;
    const failed = await runHook(
      () => useUnitPayments({ unitId: UNIT_U, page: 2, pageSize: 50 }),
      retryClient,
    );
    expect(failed.isError).toBe(true);
    expect(shouldRetryQuery(0, failed.error)).toBe(false);
    expect(mocks.calls.filter((c) => c.kind === "rpc" && c.selectOptions?.head)).toHaveLength(1);
    retryClient.clear();
  });
});
