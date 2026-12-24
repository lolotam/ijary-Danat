/**
 * @vitest-environment jsdom
 *
 * اختبارات سلوك ذاكرة التخزين المؤقت والتحديث وعدم الاتصال في لوحة مدفوعات المستأجر
 * (`RenterPaymentsPanel`) باستخدام خطّاف `usePayments` الحقيقي و`QueryClient` حقيقي
 * (PR B · FR-B3 وFR-X3).
 *
 * تتحقّق هذه الاختبارات من الإعدادات الافتراضية للتطبيق (`staleTime: 30_000`)
 * ومن بقاء الصفحات المخبّأة مرئية عند العودة إليها أو دون اتصال، ومن إعادة
 * قراءة الصفحة المصحّحة بعد تقليص العدد، ومن عرض هيكل التحميل لأي قراءة لم تتم بعد.
 */
import { act } from "react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** يعكس الإعدادات الافتراضية لعميل الاستعلام في `src/router.tsx` مع تعطيل إعادة المحاولة للاختبارات. */
const APP_QUERY_DEFAULTS = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

type PaymentFixture = {
  id: string;
  company_id: string;
  tenant_id: string;
  code: string;
  amount: number;
  currency: string;
  method: "cash";
  payment_date: string;
  created_at: string;
  status: "confirmed" | "reversed" | "pending";
  reference: string | null;
  reversed_by_payment_id: string | null;
  account_type: string | null;
  attachment_path: string | null;
  note: string | null;
  unit_id: string | null;
  created_by: string | null;
  payment_request_id: string | null;
  updated_at: string;
};

type SupabaseResult<T> = {
  data: T;
  error: null;
  count?: number;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const mocks = vi.hoisted(() => ({
  fixture: [] as PaymentFixture[],
  offsets: [] as number[],
  heldOffset: null as number | null,
  pendingRequest: null as Deferred<SupabaseResult<PaymentFixture[]>> | null,
}));

/** ينشئ وعداً مؤجّلاً يمكن حسمه أو رفضه يدوياً داخل `act`. */
function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** يبني مُنشئ استعلام متسلسل لجدول `payments` يسجّل إزاحة `range` ويحتجز إزاحة واحدة عند الطلب. */
function createPaymentsBuilder() {
  let rangeStart = 0;
  let rangeEnd = 99;
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "order", "eq", "gte", "lte", "or", "in", "limit"]) {
    builder[method] = () => builder;
  }
  builder.range = (from: number, to: number) => {
    mocks.offsets.push(from);
    rangeStart = from;
    rangeEnd = to;
    return builder;
  };
  builder.then = (
    onFulfilled?: (value: SupabaseResult<PaymentFixture[]>) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => {
    if (mocks.heldOffset !== null && rangeStart === mocks.heldOffset) {
      mocks.heldOffset = null;
      const deferred = createDeferred<SupabaseResult<PaymentFixture[]>>();
      mocks.pendingRequest = deferred;
      return deferred.promise.then(onFulfilled, onRejected);
    }
    const result: SupabaseResult<PaymentFixture[]> = {
      data: mocks.fixture.slice(rangeStart, rangeEnd + 1),
      error: null,
      count: mocks.fixture.length,
    };
    return Promise.resolve(result).then(onFulfilled, onRejected);
  };
  return builder;
}

/** يبني مُنشئ استعلام متسلسل لجدول `tenants` يُرجع قائمة فارغة دائماً. */
function createTenantsBuilder() {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "order", "eq", "in", "or", "limit"]) {
    builder[method] = () => builder;
  }
  builder.then = (
    onFulfilled?: (value: SupabaseResult<[]>) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => Promise.resolve({ data: [] as [], error: null }).then(onFulfilled, onRejected);
  return builder;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) =>
      table === "payments" ? createPaymentsBuilder() : createTenantsBuilder(),
  },
}));

const { RenterPaymentsPanel } =
  await import("@/components/admin/tenant-detail/RenterPaymentsPanel");

const RENTER_A = "aaaa1111-1111-4111-8111-111111111111";

/** ينشئ عميل استعلام بإعدادات التطبيق أو بإعدادات قديمة (`staleTime: 0`). */
function createClient(mode: "app" | "stale"): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: mode === "app" ? APP_QUERY_DEFAULTS : { retry: false },
    },
  });
}

/** يبني قائمة دفعات متسلسلة لتمييز أرقام الصفوف عبر الصفحات. */
function buildPayments(count: number): PaymentFixture[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `pay-${String(idx + 1).padStart(4, "0")}`,
    company_id: "company-1",
    tenant_id: RENTER_A,
    code: `PAY-${String(idx + 1).padStart(4, "0")}`,
    amount: 1000 - idx,
    currency: "KWD",
    method: "cash",
    payment_date: "2026-06-01",
    created_at: "2026-06-01T12:00:00Z",
    status: "confirmed",
    reference: null,
    reversed_by_payment_id: null,
    account_type: "rent",
    attachment_path: null,
    note: null,
    unit_id: null,
    created_by: null,
    payment_request_id: null,
    updated_at: "2026-06-01T12:00:00Z",
  }));
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يُصيّر اللوحة داخل `QueryClient` معطى. */
async function renderPanel(): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <RenterPaymentsPanel tenantId={RENTER_A} enabled />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
}

/** يصرف دورات المهام الدقيقة حتى يستقر React Query والواجهة. */
async function flushQueries(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** يضغط زراً داخل اللوحة بحسب نصه الدقيق. */
async function clickButton(label: string): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Button "${label}" not found`);
  await act(async () => button.click());
}

/** يقرأ أرقام الصفوف من أول خلية في كل صف داخل `tbody`. */
function rowNumbers(): number[] {
  return [...container.querySelectorAll("tbody tr")].map((row) =>
    Number(row.querySelector("td")?.textContent?.trim()),
  );
}

/** يتحقّق من وجود هيكل التحميل (`Skeleton`). */
function hasLoadingSkeleton(): boolean {
  return container.querySelectorAll(".animate-pulse").length > 0;
}

/** ينشئ مصفوفة أرقام متسلسلة من `start` بطول `length`. */
function range(start: number, length: number): number[] {
  return Array.from({ length }, (_, idx) => start + idx);
}

/** ينتقل إلى الصفحة الثانية بعد اكتمال تحميل الصفحة الأولى. */
async function openSecondPage(): Promise<void> {
  await renderPanel();
  await flushQueries();
  expect(rowNumbers()).toEqual(range(1, 100));
  await clickButton(dictionaries.en["common.next"]);
  await flushQueries();
  expect(rowNumbers()).toEqual(range(101, mocks.fixture.length - 100));
}

beforeEach(() => {
  onlineManager.setOnline(true);
  mocks.fixture = [];
  mocks.offsets = [];
  mocks.heldOffset = null;
  mocks.pendingRequest = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient?.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  onlineManager.setOnline(true);
  mocks.fixture = [];
  mocks.offsets = [];
  mocks.heldOffset = null;
  mocks.pendingRequest = null;
  vi.restoreAllMocks();
});

describe("RenterPaymentsPanel cache defaults, offline and loading", () => {
  it("shows the fresh first page immediately on Previous with no loading skeleton and no offset 0 request", async () => {
    queryClient = createClient("app");
    mocks.fixture = buildPayments(150);
    await openSecondPage();
    expect(container.textContent).toContain("2 / 2");

    const offsetsBeforePrevious = mocks.offsets.length;
    await clickButton(dictionaries.en["common.previous"]);
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
    expect(container.textContent).toContain("1 / 2");
    expect(hasLoadingSkeleton()).toBe(false);
    expect(mocks.offsets.slice(offsetsBeforePrevious)).not.toContain(0);
  });

  it("shows the fresh first page immediately on remount with no loading skeleton and no new request", async () => {
    queryClient = createClient("app");
    mocks.fixture = buildPayments(150);
    await renderPanel();
    await flushQueries();
    expect(rowNumbers()).toEqual(range(1, 100));

    const offsetsBeforeRemount = mocks.offsets.length;
    act(() => root.unmount());
    container.remove();

    await renderPanel();
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
    expect(hasLoadingSkeleton()).toBe(false);
    expect(mocks.offsets.length).toBe(offsetsBeforeRemount);
  });

  it("keeps the cached first page visible when returning to it offline on a stale client", async () => {
    queryClient = createClient("stale");
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforePrevious = mocks.offsets.length;
    await act(async () => {
      onlineManager.setOnline(false);
    });
    await clickButton(dictionaries.en["common.previous"]);
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
    expect(hasLoadingSkeleton()).toBe(false);
    expect(mocks.offsets.length).toBe(offsetsBeforePrevious);

    await act(async () => {
      onlineManager.setOnline(true);
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
  });

  it("requests offset 0 afresh after a shrink even when fresh, hiding rows and pager until resolved", async () => {
    queryClient = createClient("app");
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.heldOffset = 0;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingRequest).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 1");
    expect(container.textContent).not.toContain("1 / 2");

    await act(async () => {
      mocks.pendingRequest!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 80));
    expect(container.textContent).toContain("1 / 1");
  });

  it("shows error with Retry when the corrected offset 0 request fails, then loads rows 1..80 on Retry", async () => {
    queryClient = createClient("app");
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.heldOffset = 0;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingRequest).not.toBeNull();

    await act(async () => {
      mocks.pendingRequest!.reject(new Error("corrected read failed"));
    });
    await flushQueries();

    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    expect(container.textContent).toContain(dictionaries.en["common.retry"]);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);

    const offsetsBeforeRetry = mocks.offsets.length;
    await clickButton(dictionaries.en["common.retry"]);
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeRetry)).toContain(0);
    expect(rowNumbers()).toEqual(range(1, 80));
  });

  it("shows the loading skeleton instead of empty text when the first read starts offline", async () => {
    queryClient = createClient("app");
    mocks.fixture = buildPayments(150);
    onlineManager.setOnline(false);

    await renderPanel();
    await flushQueries();

    expect(hasLoadingSkeleton()).toBe(true);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain(dictionaries.en["common.empty"]);
    expect(mocks.offsets).toHaveLength(0);

    await act(async () => {
      onlineManager.setOnline(true);
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
  });

  it("shows the loading skeleton when the corrected page read is paused offline, then loads rows 1..80", async () => {
    queryClient = createClient("stale");
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    mocks.fixture = buildPayments(80);
    mocks.heldOffset = 100;

    let refetchPromise!: Promise<void>;
    await act(async () => {
      refetchPromise = queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();
    expect(mocks.pendingRequest).not.toBeNull();

    await act(async () => {
      onlineManager.setOnline(false);
    });
    await act(async () => {
      mocks.pendingRequest!.resolve({ data: [], error: null, count: 80 });
      await refetchPromise;
    });
    await flushQueries();

    expect(hasLoadingSkeleton()).toBe(true);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain(dictionaries.en["common.empty"]);

    await act(async () => {
      onlineManager.setOnline(true);
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 80));
    expect(container.textContent).toContain("1 / 1");
  });

  it("shows the loading skeleton with no rows or pager while the first read is in flight", async () => {
    queryClient = createClient("stale");
    mocks.fixture = buildPayments(150);
    mocks.heldOffset = 0;

    await renderPanel();
    await flushQueries();

    expect(mocks.pendingRequest).not.toBeNull();
    expect(hasLoadingSkeleton()).toBe(true);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 1");
    expect(container.textContent).not.toContain("1 / 2");

    await act(async () => {
      mocks.pendingRequest!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 150,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(range(1, 100));
    expect(container.textContent).toContain("1 / 2");
  });
});
