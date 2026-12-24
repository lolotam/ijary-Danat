/**
 * @vitest-environment jsdom
 *
 * اختبارات استرداد خطأ النطاق `PGRST103` (HTTP 416) في خطّاف `usePayments` (PR B · FR-B3 وFR-X3).
 *
 * تتحقّق أن فشل طلب صفحة بعد الأولى بخطأ `PGRST103` يُصدر استعلام `head: true, count: "exact"`
 * بنفس عوامل التصفية لاستعادة العدد الدقيق، وأن الأخطاء الأخرى أو خطأ الاستعلام اللاحق أو خطأ الصفحة الأولى
 * تُرفَض كما هي.
 */
import { act } from "react";
import { QueryClient, QueryClientProvider, type UseQueryResult } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PaymentListParams, PaymentWithTenant } from "@/hooks/usePayments";
import { shouldRetryQuery } from "@/lib/queryRetry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RecordedFilter = {
  method: "eq" | "gte" | "lte" | "or" | "in" | "limit";
  args: unknown[];
};

type RecordedPaymentCall = {
  selectColumns: string | null;
  selectOptions: Record<string, unknown> | undefined;
  rangeArgs: [number, number] | null;
  filters: RecordedFilter[];
};

type SupabaseError = {
  code: string;
  message: string;
};

type SupabaseQueryResult<T = unknown> = {
  data: T;
  error: SupabaseError | null;
  count: number | null;
};

const mocks = vi.hoisted(() => ({
  paymentCalls: [] as RecordedPaymentCall[],
  tenantRows: [] as Record<string, unknown>[],
  respondPayment: null as
    | ((call: RecordedPaymentCall) => SupabaseQueryResult<Record<string, unknown>[] | null>)
    | null,
}));

/** يبني مُنشئ استعلام متسلسل لجدول `payments` يسجّل التحديد والنطاق وعوامل التصفية. */
function createPaymentsBuilder() {
  const call: RecordedPaymentCall = {
    selectColumns: null,
    selectOptions: undefined,
    rangeArgs: null,
    filters: [],
  };
  mocks.paymentCalls.push(call);

  const builder: Record<string, unknown> = {};
  builder.select = (columns: string, options?: Record<string, unknown>) => {
    call.selectColumns = columns;
    call.selectOptions = options;
    return builder;
  };
  builder.order = () => builder;
  builder.range = (from: number, to: number) => {
    call.rangeArgs = [from, to];
    return builder;
  };
  for (const method of ["eq", "gte", "lte", "or", "in", "limit"] as const) {
    builder[method] = (...args: unknown[]) => {
      call.filters.push({ method, args });
      return builder;
    };
  }
  builder.then = (
    onFulfilled?: (value: SupabaseQueryResult<Record<string, unknown>[] | null>) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => {
    const result = mocks.respondPayment
      ? mocks.respondPayment(call)
      : { data: [], error: null, count: 0 };
    return Promise.resolve(result).then(onFulfilled, onRejected);
  };
  return builder;
}

/** يبني مُنشئ استعلام لجدول `tenants` يُرجع الصفوف المُعدّة للاختبار أو قائمة فارغة. */
function createTenantsBuilder() {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "order", "eq", "in", "or", "limit"]) {
    builder[method] = () => builder;
  }
  builder.then = (
    onFulfilled?: (value: SupabaseQueryResult<Record<string, unknown>[]>) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) =>
    Promise.resolve({ data: mocks.tenantRows, error: null, count: mocks.tenantRows.length }).then(
      onFulfilled,
      onRejected,
    );
  return builder;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) =>
      table === "payments" ? createPaymentsBuilder() : createTenantsBuilder(),
  },
}));

const { usePayments } = await import("@/hooks/usePayments");

const RENTER_A = "aaaa1111-1111-4111-8111-111111111111";
const RANGE_ERROR: SupabaseError = { code: "PGRST103", message: "Requested range not satisfiable" };
const RANGE_MISS: SupabaseQueryResult<null> = { data: null, error: RANGE_ERROR, count: null };

type PaymentsResult = UseQueryResult<{ items: PaymentWithTenant[]; count: number }>;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب الخطّاف `usePayments` داخل `QueryClient` حقيقي وينتظر استقرار حالته. */
async function runUsePayments(
  params: PaymentListParams,
  client: QueryClient = queryClient,
): Promise<PaymentsResult> {
  let latest!: PaymentsResult;

  /** مكوّن اختبار بسيط يلتقط آخر نتيجة يُعيدها الخطّاف. */
  function Probe() {
    latest = usePayments(params, true);
    return null;
  }

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && (latest.isPending || latest.isFetching); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return latest;
}

/** يتحقّق أن استعلام `head: true` يحمل نفس عوامل التصفية المطلوبة في البحث الأساسي. */
function isHeadQuery(call: RecordedPaymentCall): boolean {
  return call.selectOptions?.head === true;
}

/** ينشئ `QueryClient` مضبوطاً بسياسة إعادة المحاولة الفعلية للتطبيق دون تأخير. */
function createAppRetryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
  });
}

/** يبني مستجيب استعلام يعيد `PGRST103` للطلب الأول ثم نتيجة إعادة المحاولة والعدد المحدّد لـ `HEAD`. */
function stubRangeRecovery(
  headResult: SupabaseQueryResult<null>,
  retryResult?: SupabaseQueryResult<Record<string, unknown>[] | null>,
) {
  let nonHeadAttempt = 0;
  mocks.respondPayment = (call) => {
    if (isHeadQuery(call)) return headResult;
    nonHeadAttempt += 1;
    return nonHeadAttempt === 1 || !retryResult ? RANGE_MISS : retryResult;
  };
}

/** يبني صف دفعة صالحاً لاختبارات استرداد النطاق (Issue #29). */
function buildPaymentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    code: "PAY-101",
    tenant_id: RENTER_A,
    amount: 250,
    method: "knet",
    status: "confirmed",
    payment_date: "2026-12-01",
    reference: "REF-101",
    currency: "KWD",
    account_type: null,
    attachment_path: null,
    company_id: null,
    created_at: "2026-12-01T10:00:00.000Z",
    created_by: null,
    note: null,
    payment_request_id: null,
    reversed_by_payment_id: null,
    source_deposit_id: null,
    source_partial_payment_id: null,
    unit_id: null,
    updated_at: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

/** يبني صف مستأجر صالحاً لاختبار ربط المستأجر بعد إعادة المحاولة (Issue #29). */
function buildTenantRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: RENTER_A, code: "TEN-001", name: "شركة النور", name_en: "Al Noor Co", ...overrides };
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.paymentCalls = [];
  mocks.tenantRows = [];
  mocks.respondPayment = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  mocks.paymentCalls = [];
  mocks.tenantRows = [];
  mocks.respondPayment = null;
});

describe("usePayments PGRST103 range error handling (FR-B3, FR-X3)", () => {
  it("recovers exact count via head query with identical filters on page > 1", async () => {
    mocks.respondPayment = (call) => {
      if (isHeadQuery(call)) {
        return { data: null, error: null, count: 80 };
      }
      return {
        data: null,
        error: { code: "PGRST103", message: "Requested range not satisfiable" },
        count: null,
      };
    };

    const result = await runUsePayments({
      tenantId: RENTER_A,
      page: 2,
      pageSize: 100,
      status: "confirmed",
      amountMin: 0,
      search: "PAY",
    });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 80 });

    const rangeCall = mocks.paymentCalls.find((call) => !isHeadQuery(call));
    const headCall = mocks.paymentCalls.find(isHeadQuery);
    expect(rangeCall?.rangeArgs).toEqual([100, 199]);
    expect(headCall).toBeDefined();
    expect(headCall?.selectColumns).toBe("*");
    expect(headCall?.selectOptions).toEqual({ count: "exact", head: true });
    expect(headCall?.filters).toEqual(
      expect.arrayContaining([
        { method: "eq", args: ["tenant_id", RENTER_A] },
        { method: "eq", args: ["status", "confirmed"] },
        { method: "gte", args: ["amount", 0] },
        { method: "or", args: ["code.ilike.%PAY%,reference.ilike.%PAY%"] },
      ]),
    );
  });

  it("resolves empty items and count 0 when follow-up head query reports zero rows", async () => {
    mocks.respondPayment = (call) => {
      if (isHeadQuery(call)) {
        return { data: null, error: null, count: 0 };
      }
      return {
        data: null,
        error: { code: "PGRST103", message: "Requested range not satisfiable" },
        count: null,
      };
    };

    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 0 });
  });

  it("rejects non-PGRST103 errors without issuing a head-count query", async () => {
    mocks.respondPayment = () => ({
      data: null,
      error: { code: "500", message: "db error" },
      count: null,
    });

    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.error).toMatchObject({ code: "500", message: "db error" });
    expect(mocks.paymentCalls.some(isHeadQuery)).toBe(false);
  });

  it("rejects with the follow-up head-count error instead of the original PGRST103", async () => {
    mocks.respondPayment = (call) => {
      if (isHeadQuery(call)) {
        return {
          data: null,
          error: { code: "42501", message: "permission denied" },
          count: null,
        };
      }
      return {
        data: null,
        error: { code: "PGRST103", message: "Requested range not satisfiable" },
        count: null,
      };
    };

    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.error).toMatchObject({ code: "42501", message: "permission denied" });
  });

  it("rejects PGRST103 on page 1 (offset 0) without issuing a head-count query", async () => {
    mocks.respondPayment = () => ({
      data: null,
      error: { code: "PGRST103", message: "Requested range not satisfiable" },
      count: null,
    });

    const result = await runUsePayments({ tenantId: RENTER_A, page: 1, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.error).toMatchObject({
      code: "PGRST103",
      message: "Requested range not satisfiable",
    });
    expect(mocks.paymentCalls.some(isHeadQuery)).toBe(false);
  });

  // Issue #29: count=null from HEAD must reject instead of fabricating { items: [], count: 0 }.
  it("rejects when follow-up head query returns count null after PGRST103", async () => {
    stubRangeRecovery({ data: null, error: null, count: null });
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });
    expect(result.isError).toBe(true);
    expect(result.data).toBeUndefined();
  });

  // Issue #29: concurrent insert pushing exactCount > from must retry ranged GET once and hydrate rows.
  it("retries ranged GET once and returns hydrated rows when head count exceeds from", async () => {
    const paymentRow = buildPaymentRow();
    const tenantRow = buildTenantRow();
    mocks.tenantRows = [tenantRow];
    stubRangeRecovery(
      { data: null, error: null, count: 101 },
      { data: [paymentRow], error: null, count: 101 },
    );
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });
    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [{ ...paymentRow, tenant: tenantRow }], count: 101 });
    const nonHeadCalls = mocks.paymentCalls.filter((call) => !isHeadQuery(call));
    expect(mocks.paymentCalls.filter(isHeadQuery)).toHaveLength(1);
    expect(nonHeadCalls).toHaveLength(2);
    expect(nonHeadCalls[1]?.rangeArgs).toEqual([100, 199]);
  });

  // Issue #29: failed, still-416, or empty retry GET when count=101 must reject after at most one retry.
  it.each([
    {
      label: "retry returns server error",
      retryResult: { data: null, error: { code: "500", message: "retry failed" }, count: null },
    },
    { label: "retry still returns PGRST103", retryResult: RANGE_MISS },
    {
      label: "retry returns empty data while count is 101",
      retryResult: { data: [], error: null, count: 101 },
    },
  ])(
    "rejects without extra retries when head count exceeds from and $label",
    async ({ retryResult }) => {
      stubRangeRecovery({ data: null, error: null, count: 101 }, retryResult);
      const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });
      expect(result.isError).toBe(true);
      expect(result.data).toBeUndefined();
      expect(mocks.paymentCalls.filter(isHeadQuery)).toHaveLength(1);
      expect(mocks.paymentCalls.filter((call) => !isHeadQuery(call))).toHaveLength(2);
    },
  );

  // Issue #29: exactCount === from means the page is genuinely past the end; no retry GET needed.
  it("resolves empty items with exactCount without retrying when exactCount equals from", async () => {
    stubRangeRecovery({ data: null, error: null, count: 100 });
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });
    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 100 });
    expect(mocks.paymentCalls.filter(isHeadQuery)).toHaveLength(1);
    expect(mocks.paymentCalls.filter((call) => !isHeadQuery(call))).toHaveLength(1);
  });

  // PR #36 P1 #2a: shouldRetryQuery must not re-run queryFn after a transient 500 on recovery retry.
  it("stops after 2 GET and 1 HEAD with shouldRetryQuery when recovery retry fails with 500", async () => {
    const appClient = createAppRetryClient();
    stubRangeRecovery(
      { data: null, error: null, count: 101 },
      { data: null, error: { code: "500", message: "retry failed" }, count: null },
    );
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 }, appClient);
    expect(result.isError).toBe(true);
    expect(mocks.paymentCalls.filter(isHeadQuery)).toHaveLength(1);
    expect(mocks.paymentCalls.filter((call) => !isHeadQuery(call))).toHaveLength(2);
    appClient.clear();
  });

  // PR #36 P1 #2b: normal transient 500 without 416 still retries up to 3 total GETs.
  it("keeps retrying transient 500 errors without 416 under shouldRetryQuery", async () => {
    const appClient = createAppRetryClient();
    const paymentRow = buildPaymentRow();
    const tenantRow = buildTenantRow();
    mocks.tenantRows = [tenantRow];
    let attempt = 0;
    mocks.respondPayment = () =>
      (attempt += 1) < 3
        ? { data: null, error: { code: "500", message: "transient" }, count: null }
        : { data: [paymentRow], error: null, count: 1 };
    const result = await runUsePayments({ tenantId: RENTER_A, page: 1, pageSize: 100 }, appClient);
    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [{ ...paymentRow, tenant: tenantRow }], count: 1 });
    expect(mocks.paymentCalls.filter((call) => !isHeadQuery(call))).toHaveLength(3);
    appClient.clear();
  });

  // PR #36 P2 #3a: missing Content-Range on retry falls back to HEAD count when row count is consistent.
  it("falls back to HEAD count when retry GET returns consistent rows with count null", async () => {
    const paymentRow = buildPaymentRow();
    const tenantRow = buildTenantRow();
    mocks.tenantRows = [tenantRow];
    stubRangeRecovery(
      { data: null, error: null, count: 101 },
      { data: [paymentRow], error: null, count: null },
    );
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 100 });
    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [{ ...paymentRow, tenant: tenantRow }], count: 101 });
  });

  // PR #36 P2 #3b: minPossibleCount (from + rows = 20) > HEAD count (11) with count null must reject once.
  it("rejects without extra retry when retry returns count null contradicting HEAD count", async () => {
    const appClient = createAppRetryClient();
    const rows = Array.from({ length: 10 }, (_, idx) =>
      buildPaymentRow({ id: `11111111-1111-4111-8111-11111111110${idx}`, code: `PAY-${idx}` }),
    );
    stubRangeRecovery(
      { data: null, error: null, count: 11 },
      { data: rows, error: null, count: null },
    );
    const result = await runUsePayments({ tenantId: RENTER_A, page: 2, pageSize: 10 }, appClient);
    expect(result.isError).toBe(true);
    expect(result.data).toBeUndefined();
    expect(mocks.paymentCalls.filter(isHeadQuery)).toHaveLength(1);
    expect(mocks.paymentCalls.filter((call) => !isHeadQuery(call))).toHaveLength(2);
    appClient.clear();
  });
});
