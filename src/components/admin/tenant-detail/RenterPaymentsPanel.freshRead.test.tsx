/**
 * @vitest-environment jsdom
 *
 * اختبارات القراءة الجديدة بعد تقليص العدد الإجمالي في لوحة مدفوعات المستأجر
 * (`RenterPaymentsPanel`) باستخدام خطّاف `usePayments` الحقيقي (PR B · FR-B3 وFR-X3).
 *
 * تتحقّق أن تقليص العدد أثناء فتح الصفحة الثانية يفرض طلباً جديداً بإزاحة 0
 * ويخفي الصفوف المخبّأة ومؤشّر الترقيم حتى وصول الاستجابة الطازجة، ثم يعرض
 * الحالة الفارغة أو الصفوف المرقّمة 1..N حسب النتيجة الجديدة.
 */
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  error: { code: string; message: string } | null;
  count?: number | null;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const mocks = vi.hoisted(() => ({
  fixture: [] as PaymentFixture[],
  offsets: [] as number[],
  holdOffsetZero: false,
  simulatePgrst103: false,
  pendingOffsetZero: null as Deferred<SupabaseResult<PaymentFixture[] | null>> | null,
}));

/** ينشئ وعداً مؤجّلاً يمكن حسمه يدوياً داخل `act` لمحاكاة تأخر استجابة الخادم. */
function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** يبني مُنشئ استعلام متسلسل لجدول `payments` يسجّل إزاحة `range` ويُرجع شريحة من العيّنة الحالية. */
function createPaymentsBuilder() {
  let rangeStart = 0;
  let rangeEnd = 99;
  let isHeadQuery = false;
  const builder: Record<string, unknown> = {};
  builder.select = (_columns?: string, options?: { head?: boolean }) => {
    isHeadQuery = options?.head === true;
    return builder;
  };
  for (const method of ["order", "eq", "gte", "lte", "or", "in", "limit"]) {
    builder[method] = () => builder;
  }
  builder.range = (from: number, to: number) => {
    mocks.offsets.push(from);
    rangeStart = from;
    rangeEnd = to;
    return builder;
  };
  builder.then = (
    onFulfilled?: (value: SupabaseResult<PaymentFixture[] | null>) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => {
    if (mocks.simulatePgrst103) {
      if (isHeadQuery) {
        return Promise.resolve({
          data: null,
          error: null,
          count: mocks.fixture.length,
        }).then(onFulfilled, onRejected);
      }
      if (rangeStart > 0 && rangeStart >= mocks.fixture.length) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST103", message: "Requested range not satisfiable" },
          count: null,
        }).then(onFulfilled, onRejected);
      }
    }
    if (rangeStart === 0 && mocks.holdOffsetZero) {
      const deferred = createDeferred<SupabaseResult<PaymentFixture[] | null>>();
      mocks.pendingOffsetZero = deferred;
      return deferred.promise.then(onFulfilled, onRejected);
    }
    const result: SupabaseResult<PaymentFixture[] | null> = {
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

/** يطابق إعدادات `QueryClient` الافتراضية في `src/router.tsx` لاختبار الذاكرة الطازجة. */
const APP_QUERY_DEFAULTS = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

/** يبني قائمة دفعات متسلسلة لتمييز أرقام الصفوف عبر الصفحتين. */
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

/** يُصيّر اللوحة داخل `QueryClient` حقيقي مع تعطيل إعادة المحاولة التلقائية. */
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

/** ينتقل إلى الصفحة الثانية بعد اكتمال تحميل الصفحة الأولى. */
async function openSecondPage(): Promise<void> {
  await renderPanel();
  await flushQueries();
  expect(rowNumbers()[0]).toBe(1);
  await clickButton(dictionaries.en["common.next"]);
  await flushQueries();
  expect(rowNumbers()[0]).toBe(101);
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.fixture = [];
  mocks.offsets = [];
  mocks.holdOffsetZero = false;
  mocks.simulatePgrst103 = false;
  mocks.pendingOffsetZero = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  mocks.fixture = [];
  mocks.offsets = [];
  mocks.holdOffsetZero = false;
  mocks.simulatePgrst103 = false;
  mocks.pendingOffsetZero = null;
  vi.restoreAllMocks();
});

describe("RenterPaymentsPanel fresh read after count shrink (FR-B3, FR-X3)", () => {
  it("fetches offset 0 afresh and hides cached rows and pager when 101 rows shrink to zero", async () => {
    mocks.fixture = buildPayments(101);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = [];
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 1");
    expect(container.textContent).not.toContain("1 / 2");

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({ data: [], error: null, count: 0 });
    });
    await flushQueries();

    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).toContain(dictionaries.en["common.empty"]);
    expect(container.textContent).not.toContain("1 / 1");
    expect(container.textContent).not.toContain("1 / 2");
  });

  it("fetches offset 0 afresh, hides rows while pending, then shows rows 1..80 when 150 shrink to 80", async () => {
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(Array.from({ length: 80 }, (_, idx) => idx + 1));
    expect(container.textContent).toContain("1 / 1");
  });

  it("stays on page 2 of 2 with rows 101..120 when 150 rows shrink to 120", async () => {
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    mocks.fixture = buildPayments(120);
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(container.textContent).toContain("2 / 2");
    expect(rowNumbers()).toEqual(Array.from({ length: 20 }, (_, idx) => 101 + idx));
  });

  it("fetches offset 0 afresh and hides cached rows when Date.now returns equal timestamps", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: APP_QUERY_DEFAULTS } });
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 2");
    expect(container.textContent).not.toContain("1 / 1");

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(Array.from({ length: 80 }, (_, idx) => idx + 1));
    expect(container.textContent).toContain("1 / 1");
  });

  it("fetches offset 0 afresh and hides cached rows when the clock steps backward before shrink detection", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_020_000);
    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: APP_QUERY_DEFAULTS } });
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    nowSpy.mockReturnValue(1_700_000_010_000);
    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 2");
    expect(container.textContent).not.toContain("1 / 1");

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(Array.from({ length: 80 }, (_, idx) => idx + 1));
    expect(container.textContent).toContain("1 / 1");
  });

  it("keeps cached rows hidden across unmount and remount until corrected page 1 settles", async () => {
    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: APP_QUERY_DEFAULTS } });
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.fixture = buildPayments(80);
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();

    // إعادة التركيب بنفس `QueryClient` قبل حسم إزاحة 0 لا يجب أن تُظهر الصفوف القديمة المخبّأة.
    act(() => root.unmount());
    container.remove();
    await renderPanel();
    await flushQueries();

    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("PAY-0100");
    expect(container.textContent).not.toContain("1 / 2");
    expect(container.textContent).not.toContain("1 / 1");

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(Array.from({ length: 80 }, (_, idx) => idx + 1));
    expect(container.textContent).toContain("1 / 1");
  });

  it("recovers from PostgREST 416/PGRST103 on shrink, evicts stale page 1, and loads rows 1..80", async () => {
    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: APP_QUERY_DEFAULTS } });
    mocks.fixture = buildPayments(150);
    await openSecondPage();

    const offsetsBeforeShrink = mocks.offsets.length;
    mocks.simulatePgrst103 = true;
    mocks.fixture = buildPayments(80);
    mocks.holdOffsetZero = true;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["payments"], type: "active" });
    });
    await flushQueries();

    expect(container.textContent).not.toContain(dictionaries.en["common.error"]);
    expect(container.textContent).not.toContain("2 / 2");
    expect(mocks.offsets.slice(offsetsBeforeShrink)).toContain(0);
    expect(mocks.pendingOffsetZero).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(container.textContent).not.toContain("1 / 2");
    expect(container.textContent).not.toContain("1 / 1");

    await act(async () => {
      mocks.pendingOffsetZero!.resolve({
        data: mocks.fixture.slice(0, 100),
        error: null,
        count: 80,
      });
    });
    await flushQueries();

    expect(rowNumbers()).toEqual(Array.from({ length: 80 }, (_, idx) => idx + 1));
    expect(container.textContent).toContain("1 / 1");
  });
});
