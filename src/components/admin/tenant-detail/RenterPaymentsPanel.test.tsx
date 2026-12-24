/**
 * @vitest-environment jsdom
 *
 * اختبارات لوحة مدفوعات المستأجر المشتركة (`RenterPaymentsPanel`) — PR B · FR-B3 وFR-X3.
 *
 * تغطي الترقيم بواقع 100 صف في الصفحة، واستمرار الترقيم بعد الفرز المحلّي،
 * وسلوك فشل الصفحة الثانية، وتقليص العدد الإجمالي، وتجاهل الأعداد القديمة
 * عند تبديل المستأجر أو تغيّر الصلاحية.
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

type PaymentsResponse = {
  data: { items: PaymentFixture[]; count: number } | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  isSuccess: boolean;
  error: Error | null;
  refetch: ReturnType<typeof vi.fn>;
};

const mocks = vi.hoisted(() => ({
  usePayments: vi.fn(),
  refetch: vi.fn(),
  lastCalls: [] as Array<{
    params: { tenantId?: string; page?: number; pageSize?: number };
    enabled?: boolean;
  }>,
}));

vi.mock("@/hooks/usePayments", () => ({
  usePayments: (
    params: { tenantId?: string; page?: number; pageSize?: number },
    enabled?: boolean,
  ) => {
    mocks.lastCalls.push({ params, enabled });
    return mocks.usePayments(params, enabled);
  },
}));

const { RenterPaymentsPanel } =
  await import("@/components/admin/tenant-detail/RenterPaymentsPanel");

const RENTER_A = "aaaa1111-1111-4111-8111-111111111111";
const RENTER_B = "bbbb2222-2222-4222-8222-222222222222";

/** يبني مجموعة دفعات مرتبة بوجود أوقات متساوية ودفعات معكوسة وغير موزّعة. */
function buildPayments(count: number, tenantId = RENTER_A): PaymentFixture[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `pay-${tenantId.slice(0, 4)}-${String(idx + 1).padStart(4, "0")}`,
    company_id: "company-1",
    tenant_id: tenantId,
    code: `PAY-${String(idx + 1).padStart(4, "0")}`,
    amount: 1000 - idx,
    currency: "KWD",
    method: "cash",
    payment_date: "2026-06-01",
    created_at: "2026-06-01T12:00:00Z",
    status: idx % 17 === 0 ? "reversed" : "confirmed",
    reference: idx % 10 === 0 ? null : `REF-${idx + 1}`,
    reversed_by_payment_id: null,
    account_type: idx === 0 ? null : "rent",
    attachment_path: null,
    note: null,
    unit_id: null,
    created_by: null,
    payment_request_id: null,
    updated_at: "2026-06-01T12:00:00Z",
  }));
}

/** يبني استجابة استعلام ناجحة لصفحة مدفوعات. */
function okResponse(items: PaymentFixture[], count: number): PaymentsResponse {
  return {
    data: { items, count },
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: mocks.refetch,
  };
}

/** يبني استجابة خطأ لصفحة مدفوعات. */
function errResponse(message = "boom"): PaymentsResponse {
  return {
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: true,
    isSuccess: false,
    error: new Error(message),
    refetch: mocks.refetch,
  };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب اللوحة بالخصائص المطلوبة داخل `QueryClientProvider`. */
async function renderPanel(tenantId: string, enabled = true): Promise<void> {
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
          <RenterPaymentsPanel tenantId={tenantId} enabled={enabled} />
        </I18nProvider>
      </QueryClientProvider>,
    );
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

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.lastCalls = [];
  mocks.refetch.mockReset().mockResolvedValue(undefined);
  mocks.usePayments.mockReset().mockReturnValue(okResponse([], 0));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("RenterPaymentsPanel paging and numbering (FR-B3)", () => {
  it.each([0, 100, 101, 160])(
    "traverses %i rows with 100 per page and exact count",
    async (total) => {
      const dataset = buildPayments(total);
      mocks.usePayments.mockImplementation((params: { page?: number; pageSize?: number }) => {
        const page = params.page ?? 1;
        const size = params.pageSize ?? 100;
        const start = (page - 1) * size;
        return okResponse(dataset.slice(start, start + size), total);
      });

      await renderPanel(RENTER_A, true);

      expect(mocks.lastCalls.at(-1)?.params).toMatchObject({
        tenantId: RENTER_A,
        page: 1,
        pageSize: 100,
      });
      if (total === 0) {
        expect(container.textContent).toContain(dictionaries.en["common.empty"]);
        return;
      }

      const firstPageRows = rowNumbers();
      expect(firstPageRows[0]).toBe(1);
      expect(firstPageRows.at(-1)).toBe(Math.min(100, total));

      if (total > 100) {
        await clickButton(dictionaries.en["common.next"]);
        const secondPageRows = rowNumbers();
        expect(secondPageRows[0]).toBe(101);
        expect(secondPageRows.at(-1)).toBe(total);
        expect(container.textContent).toContain("PAY-0101");
        expect(container.textContent).toContain(`PAY-${String(total).padStart(4, "0")}`);
      }
    },
  );

  it("keeps server-order row numbers starting at 101 on page 2 after page-local sorting", async () => {
    const dataset = buildPayments(120);
    mocks.usePayments.mockImplementation((params: { page?: number; pageSize?: number }) => {
      const page = params.page ?? 1;
      const size = params.pageSize ?? 100;
      const start = (page - 1) * size;
      return okResponse(dataset.slice(start, start + size), dataset.length);
    });

    await renderPanel(RENTER_A, true);
    await clickButton(dictionaries.en["common.next"]);
    expect(rowNumbers()[0]).toBe(101);

    // الفرز المحلّي بعمود المبلغ يعيد ترتيب الصفوف لكن أرقام الصفوف تظل 101..120 حسب ترتيب العرض.
    const expectedOrder = Array.from({ length: 20 }, (_, idx) => 101 + idx);
    await clickButton(dictionaries.en["payments.amount"]);
    expect(rowNumbers()).toEqual(expectedOrder);

    await clickButton(dictionaries.en["payments.amount"]);
    expect(rowNumbers()).toEqual(expectedOrder);
  });

  it("does not query payments when enabled is false and resets to page 1 on Renter switch", async () => {
    const dataset = buildPayments(150);
    mocks.usePayments.mockImplementation((params: { page?: number; pageSize?: number }) => {
      const page = params.page ?? 1;
      const size = params.pageSize ?? 100;
      const start = (page - 1) * size;
      return okResponse(dataset.slice(start, start + size), dataset.length);
    });

    await renderPanel(RENTER_A, false);
    expect(mocks.lastCalls.at(-1)?.enabled).toBe(false);

    await renderPanel(RENTER_A, true);
    await clickButton(dictionaries.en["common.next"]);
    expect(mocks.lastCalls.at(-1)?.params.page).toBe(2);

    await renderPanel(RENTER_B, true);
    expect(mocks.lastCalls.at(-1)?.params).toMatchObject({ tenantId: RENTER_B, page: 1 });
  });
});

describe("RenterPaymentsPanel failure handling and stale counts (FR-X3)", () => {
  it("never shows 2 / 1 on a failed second page, retries the same page, and offers return to page 1", async () => {
    const dataset = buildPayments(150);
    mocks.usePayments.mockImplementation((params: { page?: number; pageSize?: number }) => {
      if (params.page === 2) return errResponse("page 2 failed");
      return okResponse(dataset.slice(0, 100), 150);
    });

    await renderPanel(RENTER_A, true);
    await clickButton(dictionaries.en["common.next"]);

    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).toContain("2 / 2");

    await clickButton(dictionaries.en["common.retry"] ?? "Retry");
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(mocks.lastCalls.at(-1)?.params.page).toBe(2);

    // زر العودة إلى الصفحة الأولى يظهر عند فشل الصفحة الثانية ويُعيد المستخدم إلى الصفحة 1 مباشرةً.
    expect(container.textContent).toContain(dictionaries.en["common.backToFirstPage"]);
    await clickButton(dictionaries.en["common.backToFirstPage"]);
    expect(mocks.lastCalls.at(-1)?.params.page).toBe(1);
    expect(rowNumbers()[0]).toBe(1);

    // العودة إلى الصفحة الثانية الفاشلة ثم تقليص العدد إلى 80 تنقل اللوحة للصفحة الأخيرة الصالحة (1).
    await clickButton(dictionaries.en["common.next"]);
    expect(mocks.lastCalls.at(-1)?.params.page).toBe(2);
    mocks.usePayments.mockImplementation((params: { page?: number }) =>
      okResponse(dataset.slice(0, 80), params.page === 1 ? 80 : 80),
    );
    await renderPanel(RENTER_A, true);
    expect(mocks.lastCalls.at(-1)?.params.page).toBe(1);
    expect(rowNumbers()).toHaveLength(80);
  });

  it("hides the pager and discards stale count after a Renter switch or access change", async () => {
    const datasetA = buildPayments(150, RENTER_A);
    mocks.usePayments.mockImplementation(
      (params: { tenantId?: string; page?: number }, enabled?: boolean) => {
        if (!enabled) return okResponse([], 0);
        if (params.tenantId === RENTER_B) return errResponse("renter b failed");
        return okResponse(datasetA.slice(0, 100), 150);
      },
    );

    await renderPanel(RENTER_A, true);
    expect(container.textContent).toContain("1 / 2");

    await renderPanel(RENTER_B, true);
    expect(container.textContent).not.toContain("1 / 2");
    expect(container.textContent).not.toContain("2 / 1");
    expect(container.textContent).toContain(dictionaries.en["common.retry"] ?? "Retry");

    await renderPanel(RENTER_B, false);
    expect(mocks.lastCalls.at(-1)?.enabled).toBe(false);
    expect(container.textContent).not.toContain("1 / 2");
  });
});
