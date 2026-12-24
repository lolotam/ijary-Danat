/**
 * @vitest-environment jsdom
 *
 * اختبارات الصلاحيات وفشل التحقّق من الأدوار في صفحة تفاصيل المستأجر (PR B · السيناريوهان 4 و5).
 *
 * تُثبت أن غياب صلاحية قراءة المدفوعات يمنع طلبات المدفوعات ويُخفي أي مبلغ مخبّأ،
 * وأن فشل قراءة الأدوار أو الصلاحيات يُظهر خطأً قابلاً لإعادة المحاولة قبل أي رفض.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import { formatKwd } from "@/lib/money";
import { PERMISSIONS } from "@/lib/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RENTER_ID = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  permissionsRetry: vi.fn(),
  permissionsState: {
    roles: ["accountant"] as string[],
    isAdmin: false,
    isStaff: true,
    allowed: new Set<string>(["tenants.read", "payments.read"]),
    isLoading: false,
    isPending: false,
    error: null as Error | null,
  },
  usePaymentsSummary: vi.fn(),
  usePayments: vi.fn(),
  useRealPaymentHooks: false,
  supabaseFrom: vi.fn(),
  supabaseRpc: vi.fn(),
  contracts: [] as Record<string, unknown>[],
  cachedSummary: {
    full: { count: 2, total: 750 },
    partial: { count: 0, total: 0 },
    insurance: { count: 0, total: 0 },
    refunds: { count: 0, total: 0 },
    net: 750,
  },
  cachedPaymentRow: {
    id: "pay-cached",
    company_id: "company-1",
    tenant_id: "11111111-1111-4111-8111-111111111111",
    code: "PAY-CACHED",
    amount: 750,
    currency: "KWD",
    method: "cash",
    payment_date: "2026-05-01",
    created_at: "2026-05-01T10:00:00Z",
    status: "confirmed",
    reference: null,
    reversed_by_payment_id: null,
    account_type: "rent",
    attachment_path: null,
    note: null,
    unit_id: null,
    created_by: null,
    payment_request_id: null,
    updated_at: "2026-05-01T10:00:00Z",
  },
}));

/** يبني نتيجة استعلام موحّدة ناجحة لبقية اعتمادات الصفحة. */
function okQuery<T>(data: T) {
  return {
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  };
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    ...options,
    useParams: () => ({ id: RENTER_ID }),
  }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
  useRouter: () => ({ invalidate: vi.fn(), navigate: vi.fn() }),
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    roles: mocks.permissionsState.roles,
    isAdmin: mocks.permissionsState.isAdmin,
    isStaff: mocks.permissionsState.isStaff,
    can: (code: string) => mocks.permissionsState.allowed.has(code),
    canAny: (codes: readonly string[]) =>
      codes.some((code) => mocks.permissionsState.allowed.has(code)),
    isLoading: mocks.permissionsState.isLoading,
    isPending: mocks.permissionsState.isPending,
    error: mocks.permissionsState.error,
    retry: mocks.permissionsRetry,
  }),
}));

vi.mock("@/hooks/useTenants", () => ({
  useTenant: () =>
    okQuery({
      id: RENTER_ID,
      code: "TEN-0001",
      name: "Renter Access",
      name_ar: "مستأجر الصلاحيات",
      name_en: "Renter Access",
      category: "commercial",
      lifecycle: "active",
      mobile: "+96550000001",
      whatsapp: "+96550000001",
      email: "access@example.test",
      nationality: "KW",
      preferred_language: "en",
      commercial_name: null,
      commercial_name_ar: null,
      commercial_name_en: null,
      authorized_manager: null,
      authorized_manager_civil_id: null,
      owner_civil_id: null,
      commercial_address: null,
      tenant_portal_enabled: false,
    }),
  useSetTenantBlocked: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useCompany", () => ({ useCompany: () => okQuery({ id: "company-1" }) }));
vi.mock("@/hooks/useLinkedBrand", () => ({
  useBrandsForTenantContracts: () => okQuery(new Map()),
  brandForSelectedContract: () => null,
}));
vi.mock("@/hooks/useContracts", () => ({
  useContracts: () => okQuery({ items: mocks.contracts, count: mocks.contracts.length }),
  useContractUnits: () => okQuery([]),
  useConcessions: () => okQuery([]),
}));
vi.mock("@/hooks/useContractPayments", () => ({ useContractPayments: () => okQuery([]) }));
vi.mock("@/hooks/useInvoices", () => ({ useInvoices: () => okQuery({ items: [], count: 0 }) }));
vi.mock("@/hooks/useInvoiceDiscounts", () => ({
  useInvoiceDiscounts: () => okQuery(new Map()),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => mocks.supabaseFrom(table),
    rpc: (...args: unknown[]) => mocks.supabaseRpc(...args),
  },
}));
vi.mock("@/hooks/usePaymentsSummary", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/usePaymentsSummary")>(
    "@/hooks/usePaymentsSummary",
  );
  return {
    usePaymentsSummary: (
      params?: { method?: string; search?: string; status?: string; tenantId?: string },
      enabled?: boolean,
    ) =>
      mocks.useRealPaymentHooks
        ? actual.usePaymentsSummary(params, enabled)
        : mocks.usePaymentsSummary(params, enabled),
  };
});
vi.mock("@/hooks/usePayments", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/usePayments")>("@/hooks/usePayments");
  return {
    usePayments: (params?: Record<string, unknown>, enabled?: boolean) =>
      mocks.useRealPaymentHooks
        ? actual.usePayments(params, enabled)
        : mocks.usePayments(params, enabled),
    useCreateManualPayment: () => ({ mutate: vi.fn(), isPending: false }),
  };
});
vi.mock("@/components/admin/SendManualMessageDialog", () => ({
  SendManualMessageDialog: () => null,
}));
vi.mock("@/components/admin/tenants/TenantFormDialog", () => ({
  TenantFormDialog: () => null,
}));
vi.mock("@/components/admin/TenantDocumentsManager", () => ({
  TenantDocumentsManager: () => null,
}));
vi.mock("@/components/admin/PaymentSidePanels", () => ({
  PartialPaymentsPanel: () => null,
}));
vi.mock("@/components/admin/tenant-detail/ContractPortalVisibilityCard", () => ({
  ContractPortalVisibilityCard: () => null,
}));
vi.mock("@/components/admin/whatsapp/WhatsAppChatLink", () => ({
  WhatsAppChatLink: () => null,
}));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/exportAudit", () => ({ auditPrint: vi.fn() }));

const { Route } = await import("@/routes/admin.tenants.$id.index");
const TenantDetailPage = (Route as unknown as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;

/** يركّب صفحة تفاصيل المستأجر بالإنجليزية ويترك المؤثرات تستقر. */
async function mountPage(): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <TenantDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
}

/** ينشّط تبويب Radix باستخدام `mousedown` مطابقاً لسلوك المتصفح. */
async function openTab(label: string): Promise<void> {
  const trigger = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!trigger) throw new Error(`Tab "${label}" not found`);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
}

/** يضغط زر إعادة المحاولة بالاعتماد على نص المفتاح `common.retry`. */
function findRetryButton(): HTMLButtonElement | null {
  const label = dictionaries.en["common.retry"] ?? "Retry";
  return (
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === label,
    ) ?? null
  );
}

beforeEach(() => {
  mocks.permissionsRetry.mockReset();
  mocks.useRealPaymentHooks = false;
  mocks.supabaseFrom.mockReset();
  mocks.supabaseRpc.mockReset();
  mocks.contracts = [];
  mocks.permissionsState = {
    roles: ["accountant"],
    isAdmin: false,
    isStaff: true,
    allowed: new Set([PERMISSIONS.TENANTS_READ, PERMISSIONS.PAYMENTS_READ]),
    isLoading: false,
    isPending: false,
    error: null,
  };
  // نحاكي وجود بيانات مخبّأة من جلسة سابقة مصرّح بها حتى نتحقّق أن الصفحة لا تعرضها عند فقدان الصلاحية.
  mocks.usePaymentsSummary.mockReset().mockImplementation(() => ({
    data: mocks.cachedSummary,
    isLoading: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  }));
  mocks.usePayments.mockReset().mockImplementation(() => ({
    data: { items: [mocks.cachedPaymentRow], count: 1 },
    isLoading: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  }));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("Renter detail access control (scenario 4)", () => {
  const allPaymentsLabel = dictionaries.en["tenants.allPayments"] ?? "All payments";

  it("keeps zero fallback and disables both payment queries with cached data when payments.read is missing", async () => {
    mocks.permissionsState.allowed = new Set([PERMISSIONS.TENANTS_READ]);

    await mountPage();
    await openTab(allPaymentsLabel);

    expect(container.textContent).toContain(formatKwd(0, "en"));
    expect(container.textContent).not.toContain(formatKwd(750, "en"));
    expect(container.textContent).not.toContain("PAY-CACHED");
    expect(mocks.usePaymentsSummary).toHaveBeenCalled();
    expect(mocks.usePayments).toHaveBeenCalled();
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[1]).toBe(false);
    }
    for (const call of mocks.usePayments.mock.calls) {
      expect(call[1]).toBe(false);
    }
  });

  it("keeps the existing unauthorized response when tenants.read is missing", async () => {
    mocks.permissionsState.allowed = new Set([PERMISSIONS.PAYMENTS_READ]);

    await mountPage();

    expect(container.textContent).toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain(formatKwd(750, "en"));
    expect(container.textContent).not.toContain("PAY-CACHED");
    expect(mocks.usePaymentsSummary).toHaveBeenCalled();
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[1]).toBe(false);
    }
  });

  it("sends no payments table or get_payments_summary request without payments.read in either host", async () => {
    mocks.useRealPaymentHooks = true;
    mocks.permissionsState.allowed = new Set([PERMISSIONS.TENANTS_READ]);

    // المضيف الواسع (بلا عقود).
    await mountPage();
    await openTab(allPaymentsLabel);
    expect(mocks.supabaseFrom).not.toHaveBeenCalledWith("payments");
    expect(mocks.supabaseRpc).not.toHaveBeenCalledWith("get_payments_summary", expect.anything());

    // شريط العقود (مع وجود عقد مرئي).
    mocks.contracts = [
      {
        id: "c-1",
        code: "CNT-1",
        state: "active",
        start_date: "2024-01-01",
        end_date: "2025-01-01",
        monthly_amount: 100,
      },
    ];
    await mountPage();
    await openTab(allPaymentsLabel);
    expect(mocks.supabaseFrom).not.toHaveBeenCalledWith("payments");
    expect(mocks.supabaseRpc).not.toHaveBeenCalledWith("get_payments_summary", expect.anything());
  });
});

describe("Renter detail permission lookup failure and loading (scenario 5)", () => {
  it.each([
    {
      label: "roles lookup fails with no roles",
      roles: [] as string[],
      err: new Error("roles failed"),
    },
    {
      label: "permissions lookup fails with resolved roles",
      roles: ["accountant"],
      err: new Error("perms failed"),
    },
    {
      label: "background refresh fails with cached roles and grants",
      roles: ["accountant"],
      err: new Error("refresh failed"),
    },
  ])("shows a retryable error before denial when $label", async ({ roles, err }) => {
    mocks.permissionsState.roles = roles;
    mocks.permissionsState.error = err;
    mocks.permissionsState.allowed = roles.length
      ? new Set([PERMISSIONS.TENANTS_READ, PERMISSIONS.PAYMENTS_READ])
      : new Set();

    await mountPage();

    expect(container.textContent).not.toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain(formatKwd(0, "en"));
    expect(container.textContent).not.toContain(formatKwd(750, "en"));
    expect(container.textContent).not.toContain("PAY-CACHED");
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[1]).toBe(false);
    }
    for (const call of mocks.usePayments.mock.calls) {
      expect(call[1]).toBe(false);
    }

    const retry = findRetryButton();
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());
    expect(mocks.permissionsRetry).toHaveBeenCalledTimes(1);

    // بعد نجاح إعادة المحاولة تعود الصفحة لعرض المحتوى الطبيعي.
    mocks.permissionsState.error = null;
    mocks.permissionsState.roles = ["accountant"];
    mocks.permissionsState.allowed = new Set([PERMISSIONS.TENANTS_READ, PERMISSIONS.PAYMENTS_READ]);
    await mountPage();

    expect(container.textContent).toContain(formatKwd(750, "en"));
  });

  it("hides money and disables payment reads while permissions are loading", async () => {
    mocks.permissionsState.isLoading = true;
    mocks.permissionsState.isPending = true;
    mocks.permissionsState.error = null;

    await mountPage();

    expect(container.textContent).not.toContain(formatKwd(0, "en"));
    expect(container.textContent).not.toContain(formatKwd(750, "en"));
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[1]).toBe(false);
    }
    for (const call of mocks.usePayments.mock.calls) {
      expect(call[1]).toBe(false);
    }
  });

  it("shows loading and disables payment reads when initial permission lookup is pending offline", async () => {
    mocks.permissionsState.isLoading = false;
    mocks.permissionsState.isPending = true;
    mocks.permissionsState.allowed = new Set();
    mocks.permissionsState.error = null;

    await mountPage();

    expect(container.textContent).toContain(dictionaries.en["common.loading"]);
    expect(container.textContent).not.toContain(dictionaries.en["common.notAuthorized"]);
    expect(container.textContent).not.toContain(formatKwd(0, "en"));
    expect(container.textContent).not.toContain(formatKwd(750, "en"));
    for (const call of mocks.usePaymentsSummary.mock.calls) {
      expect(call[1]).toBe(false);
    }
    for (const call of mocks.usePayments.mock.calls) {
      expect(call[1]).toBe(false);
    }
  });
});
