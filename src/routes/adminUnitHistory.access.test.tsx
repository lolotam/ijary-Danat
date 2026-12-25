/**
 * @vitest-environment jsdom
 *
 * اختبارات الصلاحيات وفشل التحميل والعقد النشط والاستجابات المتأخرة في صفحة الوحدة
 * (Spec 003 PR C · T304b).
 *
 * تتحقّق من بوابات `UNITS_READ` والصلاحيات الفرعية لكل تبويب، وحالات الخطأ وإعادة
 * المحاولة قبل إصدار رفض، وتمييز حالات بطاقة العقد النشط، وعزل استجابات وحدة سابقة
 * عن الوحدة الحالية.
 */
import { act, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import { PERMISSIONS } from "@/lib/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UNIT_A = "unit-a-1111";
const UNIT_B = "unit-b-2222";

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };

/** ينشئ وعداً مؤجّلاً لمحاكاة وصول استجابة وحدة سابقة بعد تبديل الوحدة الحالية. */
function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => ({
  params: { id: "unit-a-1111" },
  permissions: {
    isPending: false,
    isLoading: false,
    error: null as Error | null,
    allowed: new Set<string>(["units.read", "contracts.read", "invoices.read", "payments.read"]),
    retry: vi.fn(),
  },
  unitError: null as Error | null,
  unitRetry: vi.fn(),
  activeContractError: null as Error | null,
  activeContractData: null as Record<string, unknown> | null,
  storeLogoTenant: null as string | null,
  deferredUnitAContract: null as Deferred<{
    items: Record<string, unknown>[];
    count: number;
  }> | null,
  calls: { unit: 0, contracts: 0, invoices: 0, payments: 0 },
  contractEnabled: [] as boolean[],
  invoiceEnabled: [] as boolean[],
  paymentEnabled: [] as boolean[],
}));

/** يبني كائن استعلام جاهز للوحدة والعقار والعلامة التجارية. */
function okStatic<T>(data: T) {
  return {
    data,
    isLoading: false,
    isPending: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  };
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    options,
    ...options,
    useParams: () => mocks.params,
  }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    roles: ["admin"],
    isAdmin: true,
    isStaff: true,
    can: (code: string) => mocks.permissions.allowed.has(code),
    canAny: (codes: string[]) => codes.some((c) => mocks.permissions.allowed.has(c)),
    isLoading: mocks.permissions.isLoading,
    isPending: mocks.permissions.isPending,
    error: mocks.permissions.error,
    retry: mocks.permissions.retry,
  }),
}));

vi.mock("@/hooks/useUnits", () => ({
  useUnit: (id: string, enabled = true) => {
    if (enabled) mocks.calls.unit += 1;
    if (!enabled) return { ...okStatic(undefined), isSuccess: false };
    if (mocks.unitError) {
      return {
        data: undefined,
        isLoading: false,
        isPending: false,
        isFetching: false,
        isError: true,
        isSuccess: false,
        error: mocks.unitError,
        refetch: mocks.unitRetry,
      };
    }
    return okStatic({
      id,
      name: `Unit ${id}`,
      code: id.toUpperCase(),
      property_id: "prop-1",
      type: "shop",
      status: "occupied",
      area: 50,
      electricity_meter_ownership: "owner",
      default_rent: 300,
    });
  },
}));

vi.mock("@/hooks/useProperties", () => ({
  useProperty: () => okStatic({ id: "prop-1", name_ar: "عقار 1", name_en: "Property 1" }),
}));
vi.mock("@/hooks/useLinkedBrand", () => ({
  useBrandForUnit: () => okStatic(null),
  useBrandForContract: () => okStatic(null),
}));
vi.mock("@/hooks/useOptionLists", () => ({ useCatalogueLabel: () => (v: string) => v }));
vi.mock("@/lib/exportAudit", () => ({ auditPrint: vi.fn() }));
vi.mock("@/components/admin/StoreLogoCard", () => ({
  StoreLogoCard: ({ tenantName }: { tenantName: string | null }) => {
    mocks.storeLogoTenant = tenantName;
    return <div data-testid="store-logo">{tenantName ?? ""}</div>;
  },
}));

vi.mock("@/hooks/useContracts", () => ({
  useContracts: (params: Record<string, unknown> = {}, enabled = true) => {
    mocks.contractEnabled.push(enabled);
    if (enabled) mocks.calls.contracts += 1;
    return useQuery({
      queryKey: ["contracts", params],
      enabled,
      queryFn: async () => {
        if (params.unitId === UNIT_A && mocks.deferredUnitAContract) {
          return mocks.deferredUnitAContract.promise;
        }
        if (params.state === "active" && params.pageSize === 1) {
          if (mocks.activeContractError) throw mocks.activeContractError;
          return {
            items: mocks.activeContractData ? [mocks.activeContractData] : [],
            count: mocks.activeContractData ? 1 : 0,
          };
        }
        return { items: [], count: 0 };
      },
    });
  },
}));

vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: (params: Record<string, unknown> = {}, enabled = true) => {
    mocks.invoiceEnabled.push(enabled);
    if (enabled) mocks.calls.invoices += 1;
    return useQuery({
      queryKey: ["invoices", params],
      enabled,
      queryFn: async () => ({ items: [], count: 0 }),
    });
  },
}));

vi.mock("@/hooks/useUnitPayments", () => ({
  useUnitPayments: (params: Record<string, unknown>, enabled = true) => {
    mocks.paymentEnabled.push(enabled);
    if (enabled) mocks.calls.payments += 1;
    return useQuery({
      queryKey: ["payments", "unit", params],
      enabled,
      queryFn: async () => ({ items: [], count: 0 }),
    });
  },
}));

const { Route } = await import("@/routes/admin.units.$id");
const UnitDetailPage = (Route.options as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

/** يركّب صفحة الوحدة وينتظر استقرار React Query. */
async function mountPage(unitId = UNIT_A): Promise<void> {
  mocks.params = { id: unitId };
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
          <UnitDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

/** يصرف دورات React Query حتى تُحسم الوعود المتتابعة. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** يضغط زراً داخل الصفحة بحسب نصه الدقيق. */
async function clickButton(label: string): Promise<void> {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`Button "${label}" not found`);
  await act(async () => btn.click());
  await flush();
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.permissions.isPending = false;
  mocks.permissions.isLoading = false;
  mocks.permissions.error = null;
  mocks.permissions.retry.mockReset();
  mocks.permissions.allowed = new Set([
    PERMISSIONS.UNITS_READ,
    PERMISSIONS.CONTRACTS_READ,
    PERMISSIONS.INVOICES_READ,
    PERMISSIONS.PAYMENTS_READ,
  ]);
  mocks.unitError = null;
  mocks.unitRetry.mockReset();
  mocks.activeContractError = null;
  mocks.activeContractData = null;
  mocks.storeLogoTenant = null;
  mocks.deferredUnitAContract = null;
  mocks.calls = { unit: 0, contracts: 0, invoices: 0, payments: 0 };
  mocks.contractEnabled = [];
  mocks.invoiceEnabled = [];
  mocks.paymentEnabled = [];
});

afterEach(() => {
  if (root) act(() => root.unmount());
  queryClient.clear();
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("UnitDetailPage permissions, failures, and active contract card (T304b)", () => {
  it("shows loading and fires no data queries while permissions are pending", async () => {
    mocks.permissions.isPending = true;
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["common.loading"]);
    expect(mocks.calls).toEqual({ unit: 0, contracts: 0, invoices: 0, payments: 0 });
  });

  it("shows retryable error on permission lookup failure without denying or leaking cached rows", async () => {
    mocks.permissions.error = new Error("permissions boom");
    mocks.permissions.allowed = new Set();
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    expect(container.textContent).not.toContain(dictionaries.en["common.notAuthorized"]);
    await clickButton(dictionaries.en["common.retry"]);
    expect(mocks.permissions.retry).toHaveBeenCalledTimes(1);
    expect(mocks.calls).toEqual({ unit: 0, contracts: 0, invoices: 0, payments: 0 });
  });

  it("denies access cleanly and fires no queries when UNITS_READ is missing", async () => {
    mocks.permissions.allowed.delete(PERMISSIONS.UNITS_READ);
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["common.notAuthorized"]);
    expect(mocks.calls).toEqual({ unit: 0, contracts: 0, invoices: 0, payments: 0 });
  });

  it("disables only unauthorized tab queries while keeping authorized tabs active", async () => {
    mocks.permissions.allowed.delete(PERMISSIONS.INVOICES_READ);
    mocks.permissions.allowed.delete(PERMISSIONS.PAYMENTS_READ);
    await mountPage();
    expect(mocks.contractEnabled.some(Boolean)).toBe(true);
    expect(mocks.invoiceEnabled.every((v) => !v)).toBe(true);
    expect(mocks.paymentEnabled.every((v) => !v)).toBe(true);
  });

  it("distinguishes unit load failure from notFound and exposes retry", async () => {
    mocks.unitError = new Error("unit timeout");
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    expect(container.textContent).not.toContain(dictionaries.en["common.notFound"]);
    await clickButton(dictionaries.en["common.retry"]);
    expect(mocks.unitRetry).toHaveBeenCalledTimes(1);
  });

  it("distinguishes active contract empty, error with retry, and active states feeding StoreLogoCard", async () => {
    mocks.activeContractData = null;
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["units.noActiveContract"]);
    expect(mocks.storeLogoTenant).toBeNull();

    mocks.activeContractError = new Error("active failed");
    queryClient.clear();
    await mountPage();
    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    expect(container.textContent).not.toContain(dictionaries.en["units.noActiveContract"]);

    mocks.activeContractError = null;
    mocks.activeContractData = {
      id: "c-active",
      code: "CNT-ACT-1",
      state: "active",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
      monthly_amount: 450,
      tenant: { id: "t-1", name: "Renter Alpha" },
    };
    queryClient.clear();
    await mountPage();
    expect(container.textContent).toContain("Renter Alpha");
    expect(mocks.storeLogoTenant).toBe("Renter Alpha");
  });

  it("ignores late responses from unit A after switching to unit B", async () => {
    mocks.deferredUnitAContract = createDeferred();
    await mountPage(UNIT_A);

    mocks.activeContractData = {
      id: "c-b",
      code: "CNT-B-1",
      state: "active",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
      monthly_amount: 500,
      tenant: { id: "t-b", name: "Renter Beta" },
    };
    await mountPage(UNIT_B);
    expect(container.textContent).toContain("Renter Beta");

    await act(async () => {
      mocks.deferredUnitAContract!.resolve({
        items: [
          {
            id: "c-a-late",
            code: "CNT-A-LATE",
            state: "active",
            start_date: "2026-01-01",
            end_date: "2026-12-31",
            monthly_amount: 999,
            tenant: { id: "t-a", name: "Stale Renter A" },
          },
        ],
        count: 1,
      });
    });
    await flush();

    expect(container.textContent).not.toContain("Stale Renter A");
    expect(container.textContent).toContain("Renter Beta");
  });
});
