/**
 * @vitest-environment jsdom
 *
 * اختبارات تطابق معاملات الاستعلام الفعلية عبر عميل Supabase الحقيقي (Issues #29 و#31).
 *
 * تستعمل `createClient` الفعلي مع `fetch` مزيّف عند حد الشبكة للتحقّق من صيغة طلبات
 * PostgREST على السلك بين `GET` و`HEAD` ومعالجة استجابة HTTP 416.
 */
import { act } from "react";
import { createClient } from "@supabase/supabase-js";
import { QueryClient, QueryClientProvider, type UseQueryResult } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PaymentListParams, PaymentWithTenant } from "@/hooks/usePayments";
import { shouldRetryQuery } from "@/lib/queryRetry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RecordedRequest = {
  method: string;
  url: URL;
  prefer: string | null;
};

type StubHandler = (req: RecordedRequest) => Response;

const mocks = vi.hoisted(() => ({
  requests: [] as RecordedRequest[],
  handler: null as StubHandler | null,
}));

/** ينفّذ `fetch` عند حد الشبكة ويسجّل الطلب الفعلي الصادر من SDK. */
const stubFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const req: RecordedRequest = { method, url, prefer: headers.get("prefer") };
  mocks.requests.push(req);
  if (!mocks.handler) {
    throw new Error(`No stub fetch handler for ${method} ${url.pathname}`);
  }
  return mocks.handler(req);
};

const testSupabase = createClient("https://example.supabase.co", "test-anon-key", {
  global: { fetch: stubFetch },
  auth: { persistSession: false, autoRefreshToken: false },
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: testSupabase,
}));

const { usePayments } = await import("@/hooks/usePayments");

const TENANT_A = "aaaa1111-1111-4111-8111-111111111111";
const TENANT_B = "bbbb2222-2222-4222-8222-222222222222";
const PAGING_PARAMS = new Set(["select", "order", "offset", "limit"]);

type PaymentsResult = UseQueryResult<{ items: PaymentWithTenant[]; count: number }>;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يبني استجابة JSON صالحة مع رؤوس مخصّصة لطلبات PostgREST. */
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** يستخرج معاملات التصفية فقط مرتّبةً للمقارنة الكاملة بين `GET` و`HEAD`. */
function extractFilterParams(url: URL): Array<[string, string]> {
  return [...url.searchParams.entries()]
    .filter(([key]) => !PAGING_PARAMS.has(key))
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
}

/** ينشئ `QueryClient` مضبوطاً بسياسة إعادة المحاولة الفعلية للتطبيق دون تأخير. */
function createAppRetryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } },
  });
}

/** يحسب عدد طلبات المسار وطريقة HTTP المسجّلة فعلياً على السلك. */
function countRequests(pathname: string, method: string): number {
  return mocks.requests.filter((req) => req.url.pathname === pathname && req.method === method)
    .length;
}

/** يركّب الخطّاف `usePayments` داخل `QueryClient` حقيقي وينتظر استقرار حالته مع مهلة محدودة. */
async function runUsePayments(
  params: PaymentListParams,
  client: QueryClient = queryClient,
): Promise<PaymentsResult> {
  let latest!: PaymentsResult;

  /** مكوّن اختبار يلتقط آخر نتيجة يُعيدها الخطّاف. */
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
  const deadline = Date.now() + 12_000;
  while ((latest.isPending || latest.isFetching) && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  return latest;
}

/** يبني صف دفعة صالحاً لاختبارات سلك SDK الحقيقي. */
function makePaymentRow(): Record<string, unknown> {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    code: "PAY-101",
    tenant_id: TENANT_A,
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
  };
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.requests = [];
  mocks.handler = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  mocks.requests = [];
  mocks.handler = null;
});

describe("usePayments real Supabase SDK wire parity (Issues #29, #31)", () => {
  // Issue #31: verifies GET and follow-up HEAD emit identical filter params via real PostgREST SDK.
  it("preserves full query filter parity between GET and HEAD on PGRST103", async () => {
    mocks.handler = (req) => {
      if (req.url.pathname === "/rest/v1/tenants") {
        return jsonResponse([{ id: TENANT_A }, { id: TENANT_B }]);
      }
      if (req.method === "HEAD") {
        return jsonResponse(null, 200, { "content-range": "*/80" });
      }
      return jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416);
    };

    const result = await runUsePayments({
      tenantId: TENANT_A,
      status: "confirmed",
      method: "knet",
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      amountMin: 0,
      amountMax: 0,
      search: "PAY",
      page: 2,
      pageSize: 100,
    });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 80 });

    const paymentGet = mocks.requests.find(
      (req) => req.url.pathname === "/rest/v1/payments" && req.method === "GET",
    );
    const paymentHead = mocks.requests.find(
      (req) => req.url.pathname === "/rest/v1/payments" && req.method === "HEAD",
    );
    expect(paymentGet).toBeDefined();
    expect(paymentHead).toBeDefined();
    // PR #36 P2 #4: verify select matches "*" and HEAD drops paging params that GET carries.
    expect(paymentGet!.url.searchParams.get("select")).toBe("*");
    expect(paymentHead!.url.searchParams.get("select")).toBe("*");
    expect(paymentGet!.url.searchParams.get("order")).not.toBeNull();
    expect(paymentGet!.url.searchParams.get("offset")).not.toBeNull();
    expect(paymentGet!.url.searchParams.get("limit")).not.toBeNull();
    expect(paymentHead!.url.searchParams.get("order")).toBeNull();
    expect(paymentHead!.url.searchParams.get("offset")).toBeNull();
    expect(paymentHead!.url.searchParams.get("limit")).toBeNull();
    expect(extractFilterParams(paymentHead!.url)).toEqual(extractFilterParams(paymentGet!.url));
    expect(paymentHead!.url.searchParams.getAll("amount")).toEqual(["gte.0", "lte.0"]);
    expect(paymentHead!.url.searchParams.get("or")).toContain(
      `tenant_id.in.(${TENANT_A},${TENANT_B})`,
    );
    expect(paymentHead!.prefer).toContain("count=exact");
  });

  // Issue #31: HTTP 416 without PGRST103 code must still recover count via httpStatus === 416.
  it("recovers exact count when HTTP 416 omits PGRST103 error code", async () => {
    mocks.handler = (req) => {
      if (req.method === "HEAD") {
        return jsonResponse(null, 200, { "content-range": "*/80" });
      }
      return jsonResponse({ message: "Range Not Satisfiable" }, 416);
    };

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 80 });
  });

  // Issue #29: real SDK retry path when HEAD reports Content-Range: */101 on page 2.
  it("retries ranged GET and hydrates tenant when real SDK HEAD reports count 101", async () => {
    const paymentRow = makePaymentRow();
    const tenantRow = { id: TENANT_A, code: "TEN-001", name: "شركة النور" };
    let paymentGetCount = 0;

    mocks.handler = (req) => {
      if (req.url.pathname === "/rest/v1/tenants") {
        return jsonResponse([tenantRow]);
      }
      if (req.method === "HEAD") {
        return jsonResponse(null, 200, { "content-range": "*/101" });
      }
      paymentGetCount += 1;
      if (paymentGetCount === 1) {
        return jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416);
      }
      return jsonResponse([paymentRow], 200, { "content-range": "100-100/101" });
    };

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({
      items: [{ ...paymentRow, tenant: tenantRow }],
      count: 101,
    });
  });

  // Issue #29: missing Content-Range header on HEAD yields count: null and must reject.
  it("rejects when real SDK HEAD response omits Content-Range header", async () => {
    mocks.handler = (req) => {
      if (req.method === "HEAD") {
        return jsonResponse(null, 200);
      }
      return jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416);
    };

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.data).toBeUndefined();
  });

  // PR #36 P1 #1a: HTTP 416 with JSON body `null` yields { data: null, error: null, status: 416 }.
  it("recovers exact count via HEAD when HTTP 416 returns JSON null body", async () => {
    mocks.handler = (req) => {
      if (req.method === "HEAD") {
        return jsonResponse(null, 200, { "content-range": "*/80" });
      }
      return new Response("null", {
        status: 416,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isSuccess).toBe(true);
    expect(result.data).toEqual({ items: [], count: 80 });
    expect(
      mocks.requests.filter(
        (req) => req.url.pathname === "/rest/v1/payments" && req.method === "HEAD",
      ),
    ).toHaveLength(1);
  });

  // PR #36 P1 #1b: HTTP 204 (data: null, error: null) on first GET must reject instead of returning empty.
  it("rejects when initial GET returns HTTP 204 with empty body", async () => {
    mocks.handler = () => new Response(null, { status: 204 });

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.data).toBeUndefined();
  });

  // PR #36 P1 #1b: HTTP 204 on recovery retry GET must reject with a clean error, not TypeError.
  it("rejects cleanly without TypeError when recovery retry GET returns HTTP 204", async () => {
    let paymentGetCount = 0;
    mocks.handler = (req) => {
      if (req.method === "HEAD") {
        return jsonResponse(null, 200, { "content-range": "*/101" });
      }
      paymentGetCount += 1;
      if (paymentGetCount === 1) {
        return jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416);
      }
      return new Response(null, { status: 204 });
    };

    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 });

    expect(result.isError).toBe(true);
    expect(result.data).toBeUndefined();
    expect(result.error).not.toBeInstanceOf(TypeError);
  });

  // PR #36 Round 2 P1 #1a: JSON string 500 body on retry GET must still stay non-retryable.
  it("stops after 2 GET and 1 HEAD when recovery retry 500 returns a JSON string body", async () => {
    const appClient = createAppRetryClient();
    let paymentGetCount = 0;
    mocks.handler = (req) => {
      if (req.method === "HEAD") return jsonResponse(null, 200, { "content-range": "*/101" });
      paymentGetCount += 1;
      return paymentGetCount === 1
        ? jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416)
        : jsonResponse("Internal server error", 500);
    };
    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 }, appClient);
    expect(result.isError).toBe(true);
    expect(countRequests("/rest/v1/payments", "GET")).toBe(2);
    expect(countRequests("/rest/v1/payments", "HEAD")).toBe(1);
    appClient.clear();
  });

  // PR #36 Round 2 P1 #1b: JSON string 416 body followed by HEAD missing Content-Range must not retry.
  it("stops after 1 GET and 1 HEAD when 416 JSON string body is followed by null HEAD count", async () => {
    const appClient = createAppRetryClient();
    mocks.handler = (req) =>
      req.method === "HEAD" ? jsonResponse(null, 200) : jsonResponse("range miss", 416);
    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 }, appClient);
    expect(result.isError).toBe(true);
    expect(countRequests("/rest/v1/payments", "GET")).toBe(1);
    expect(countRequests("/rest/v1/payments", "HEAD")).toBe(1);
    appClient.clear();
  });

  // PR #36 Round 2 P2 #2a: persistent 503 on recovery retry GET must not trigger SDK or RQ retries.
  it("stops after 2 GET and 1 HEAD on persistent 503 during recovery retry GET", async () => {
    const appClient = createAppRetryClient();
    let paymentGetCount = 0;
    mocks.handler = (req) => {
      if (req.method === "HEAD") return jsonResponse(null, 200, { "content-range": "*/101" });
      paymentGetCount += 1;
      return paymentGetCount === 1
        ? jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416)
        : jsonResponse({ message: "Service Unavailable" }, 503);
    };
    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 }, appClient);
    expect(result.isError).toBe(true);
    expect(countRequests("/rest/v1/payments", "GET")).toBe(2);
    expect(countRequests("/rest/v1/payments", "HEAD")).toBe(1);
    appClient.clear();
  }, 15_000);

  // PR #36 Round 2 P2 #2b: persistent 503 on recovery HEAD must not trigger SDK or RQ retries.
  it("stops after 1 GET and 1 HEAD on persistent 503 during recovery HEAD", async () => {
    const appClient = createAppRetryClient();
    mocks.handler = (req) =>
      req.method === "HEAD"
        ? jsonResponse({ message: "Service Unavailable" }, 503)
        : jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416);
    const result = await runUsePayments({ tenantId: TENANT_A, page: 2, pageSize: 100 }, appClient);
    expect(result.isError).toBe(true);
    expect(countRequests("/rest/v1/payments", "GET")).toBe(1);
    expect(countRequests("/rest/v1/payments", "HEAD")).toBe(1);
    appClient.clear();
  }, 15_000);

  // PR #36 Round 2 P2 #3: post-recovery tenant hydration failure must not replay recovery or retry.
  it.each([500, 503])(
    "stops after 2 payment GET, 1 HEAD, and 1 tenant GET when tenant lookup returns %i",
    async (tenantStatus) => {
      const appClient = createAppRetryClient();
      const paymentRow = makePaymentRow();
      let paymentGetCount = 0;
      mocks.handler = (req) => {
        if (req.url.pathname === "/rest/v1/tenants") {
          return jsonResponse({ message: "Tenant lookup failed" }, tenantStatus);
        }
        if (req.method === "HEAD") return jsonResponse(null, 200, { "content-range": "*/101" });
        paymentGetCount += 1;
        return paymentGetCount === 1
          ? jsonResponse({ code: "PGRST103", message: "Requested range not satisfiable" }, 416)
          : jsonResponse([paymentRow], 200, { "content-range": "100-100/101" });
      };
      const result = await runUsePayments(
        { tenantId: TENANT_A, page: 2, pageSize: 100 },
        appClient,
      );
      expect(result.isError).toBe(true);
      expect(countRequests("/rest/v1/payments", "GET")).toBe(2);
      expect(countRequests("/rest/v1/payments", "HEAD")).toBe(1);
      expect(countRequests("/rest/v1/tenants", "GET")).toBe(1);
      appClient.clear();
    },
    15_000,
  );

  it.each([
    { table: "payments", after416: false, defect: "null row", row: null },
    { table: "tenants", after416: false, defect: "null row", row: null },
    { table: "payments", after416: true, defect: "null row", row: null },
    { table: "tenants", after416: true, defect: "null row", row: null },
    // يحذف JSON الحقل undefined؛ لا ينبغي أن يظهر المبلغ المفقود كصفر لمجرد صحة المعرّفين.
    {
      table: "payments",
      after416: false,
      defect: "missing amount",
      row: { ...makePaymentRow(), amount: undefined },
    },
    {
      table: "payments",
      after416: true,
      defect: "non-positive amount",
      row: { ...makePaymentRow(), amount: 0 },
    },
  ])(
    "rejects malformed $table rows without a TypeError (Issue #39, $defect, after 416: $after416)",
    async ({ table, after416, row }) => {
      const client = after416 ? createAppRetryClient() : queryClient;
      let paymentGets = 0;
      mocks.handler = (req) => {
        if (req.url.pathname === "/rest/v1/tenants") {
          return jsonResponse(table === "tenants" ? [row] : [{ id: TENANT_A }]);
        }
        if (req.method === "HEAD") return jsonResponse(null, 200, { "content-range": "*/101" });
        paymentGets += 1;
        if (after416 && paymentGets === 1) {
          return jsonResponse(
            { code: "PGRST103", message: "Requested range not satisfiable" },
            416,
          );
        }
        return jsonResponse(table === "payments" ? [row] : [makePaymentRow()], 200, {
          "content-range": after416 ? "100-100/101" : "0-0/1",
        });
      };

      try {
        const result = await runUsePayments(
          { tenantId: TENANT_A, page: after416 ? 2 : 1, pageSize: 100 },
          client,
        );
        expect(result.isError).toBe(true);
        expect(result.data).toBeUndefined();
        expect(countRequests("/rest/v1/payments", "GET")).toBe(after416 ? 2 : 1);
        expect(countRequests("/rest/v1/payments", "HEAD")).toBe(after416 ? 1 : 0);
        expect(countRequests("/rest/v1/tenants", "GET")).toBe(table === "tenants" ? 1 : 0);
        expect(result.error).toBeInstanceOf(Error);
        expect(result.error).not.toBeInstanceOf(TypeError);
      } finally {
        if (after416) client.clear();
      }
    },
  );
});
