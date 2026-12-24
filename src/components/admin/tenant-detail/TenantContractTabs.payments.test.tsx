/**
 * @vitest-environment jsdom
 *
 * اختبارات مضيفي لوحة المدفوعات في تفاصيل المستأجر: `TenantContractTabs` و`TenantWideTabs`
 * و`ContractTabPanel` (PR B · السيناريو 6 وFR-B3).
 *
 * تُثبت بقاء تبويب «كل المدفوعات» مفتوحاً دون تغيير العقد المختار للشعار،
 * وبقاء مبالغ العقد الموزّعة كما هي، وإعادة التعيين لأول عقد عند تبديل المستأجر.
 */
import { act, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import type { Contract } from "@/hooks/useContracts";
import type { Tenant } from "@/hooks/useTenants";
import { orderContractsOldestFirst } from "@/lib/tenantLocations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  onSelectedContractIdChange: vi.fn(),
  usePayments: vi.fn(),
  useContractPayments: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: unknown; to?: string }) => (
    <a href={to ?? "#"}>{children as never}</a>
  ),
  useRouter: () => ({ invalidate: vi.fn(), navigate: vi.fn() }),
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    roles: ["admin"],
    isAdmin: true,
    isStaff: true,
    can: () => true,
    canAny: () => true,
    isLoading: false,
    error: null,
    retry: vi.fn(),
  }),
}));
vi.mock("@/hooks/usePayments", () => ({
  usePayments: (...args: unknown[]) => mocks.usePayments(...args),
}));
vi.mock("@/hooks/useContractPayments", () => ({
  useContractPayments: (...args: unknown[]) => mocks.useContractPayments(...args),
}));
vi.mock("@/hooks/useContracts", () => ({
  useContractUnits: () => ({ data: [], isLoading: false, error: null }),
  useConcessions: () => ({ data: [], isLoading: false, error: null }),
}));
vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
}));
vi.mock("@/hooks/useInvoiceDiscounts", () => ({
  useInvoiceDiscounts: () => ({ data: new Map(), isLoading: false, error: null }),
}));
vi.mock("@/hooks/useCompany", () => ({
  useCompany: () => ({ data: { id: "company-1" }, isLoading: false, error: null }),
}));
vi.mock("@/components/admin/PaymentSidePanels", () => ({ PartialPaymentsPanel: () => null }));
vi.mock("@/components/admin/TenantDocumentsManager", () => ({
  TenantDocumentsManager: () => null,
}));
vi.mock("@/components/admin/tenant-detail/ContractPortalVisibilityCard", () => ({
  ContractPortalVisibilityCard: () => null,
}));

const { TenantContractTabs } = await import("@/components/admin/tenant-detail/TenantContractTabs");

/** يبني سجل مستأجر اختبارياً مضغوطاً. */
function makeTenant(id: string): Tenant {
  return {
    id,
    code: `TEN-${id.slice(0, 4)}`,
    name: `Tenant ${id}`,
    name_ar: `مستأجر ${id}`,
    name_en: `Tenant ${id}`,
    category: "commercial",
    lifecycle: "active",
    mobile: "+96550000001",
    whatsapp: null,
    email: null,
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
  } as unknown as Tenant;
}

/** يبني سجل عقد اختبارياً بالحد الأدنى المطلوب للعرض والترتيب. */
function makeContract(id: string, code: string, startDate: string): Contract {
  return {
    id,
    code,
    tenant_id: "tenant-1",
    state: "active",
    type: "commercial",
    start_date: startDate,
    end_date: "2027-01-01",
    monthly_amount: 100,
    deposit: 100,
    due_day: 1,
    grace_days: 5,
    duration_months: 12,
    entry_date: startDate,
    notes: null,
  } as unknown as Contract;
}

/** غلاف يحاكي حالة العقد المختار لدى الأب للتحقّق من عدم تمرير قيمة تبويب المدفوعات. */
function Harness({
  tenantId,
  tenantContracts,
  canReadPayments = true,
  clampSelected = false,
}: {
  tenantId: string;
  tenantContracts: Contract[];
  canReadPayments?: boolean;
  clampSelected?: boolean;
}) {
  const [selectedContractId, setSelectedContractId] = useState<string | null>(null);
  const orderedContractIds = orderContractsOldestFirst(tenantContracts).map(
    (contract) => contract.id,
  );
  // يحاكي سلوك صفحة التفاصيل التي تقصّر العقد المختار إلى أول عقد مرئي عند اختفاء العقد السابق.
  const effectiveSelectedId = clampSelected
    ? selectedContractId && orderedContractIds.includes(selectedContractId)
      ? selectedContractId
      : (orderedContractIds[0] ?? null)
    : selectedContractId;
  const invoices = { data: { items: [], count: 0 }, isLoading: false, error: null };
  return (
    <div>
      <span data-testid="parent-selected">{effectiveSelectedId ?? "none"}</span>
      <TenantContractTabs
        tenantId={tenantId}
        tenant={makeTenant(tenantId)}
        companyId="company-1"
        contracts={{ isLoading: false, error: null }}
        tenantContracts={tenantContracts}
        invoices={invoices as never}
        canReadPayments={canReadPayments}
        selectedContractId={effectiveSelectedId}
        onSelectedContractIdChange={(id) => {
          mocks.onSelectedContractIdChange(id);
          setSelectedContractId(id);
        }}
      />
    </div>
  );
}

/** ينشّط تبويب Radix باستخدام `mousedown` مطابقاً لسلوك المتصفح. */
async function openTab(container: HTMLElement, label: string): Promise<void> {
  const trigger = [...container.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!trigger) throw new Error(`Tab "${label}" not found`);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
}

let container: HTMLDivElement;
let root: Root;

/** يركّب الغلاف بالإنجليزية ويترك المؤثرات تستقر. */
async function mountHarness(
  tenantId: string,
  tenantContracts: Contract[],
  canReadPayments = true,
  clampSelected = false,
): Promise<void> {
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
          <Harness
            tenantId={tenantId}
            tenantContracts={tenantContracts}
            canReadPayments={canReadPayments}
            clampSelected={clampSelected}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  mocks.onSelectedContractIdChange.mockReset();
  mocks.usePayments.mockReset().mockImplementation((params?: { page?: number }) => {
    const page = params?.page ?? 1;
    const size = 100;
    const start = (page - 1) * size;
    const length = page === 1 ? 100 : 40;
    return {
      data: {
        items: Array.from({ length }, (_, i) => ({
          id: `p-${start + i + 1}`,
          code: `PAY-${start + i + 1}`,
          amount: 10,
          currency: "KWD",
          method: "cash",
          payment_date: "2026-06-01",
          status: "confirmed",
        })),
        count: 140,
      },
      isLoading: false,
      isFetching: false,
      isError: false,
      isSuccess: true,
      error: null,
      refetch: vi.fn(),
    };
  });
  mocks.useContractPayments.mockReset().mockReturnValue({
    data: [
      {
        id: "cp-1",
        code: "CPAY-1",
        payment_date: "2026-06-01",
        method: "cash",
        amount: 500,
        allocated: 175,
        status: "confirmed",
      },
    ],
    isLoading: false,
    isError: false,
    isSuccess: true,
    error: null,
  });
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("TenantContractTabs payments hosts (scenario 6)", () => {
  const allPaymentsLabel = dictionaries.en["tenants.allPayments"] ?? "All payments";

  it("renders the All payments tab using the shared panel when no contract is visible", async () => {
    await mountHarness("tenant-wide", []);

    await openTab(container, allPaymentsLabel);
    expect(container.textContent).toContain(allPaymentsLabel);
    expect(container.textContent).toContain("PAY-1");
  });

  it("keeps All payments open while keeping the parent's selected contract on contract two", async () => {
    const contractsA = [
      makeContract("c-2", "CNT-2", "2025-01-01"),
      makeContract("c-1", "CNT-1", "2024-01-01"),
    ];
    await mountHarness("tenant-a", contractsA);

    await openTab(container, "CNT-2");
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-2");

    await openTab(container, allPaymentsLabel);
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-2");
    for (const [passedId] of mocks.onSelectedContractIdChange.mock.calls) {
      expect(["c-1", "c-2"]).toContain(passedId);
    }

    const next = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === dictionaries.en["common.next"],
    );
    if (!next) throw new Error(`Button "${dictionaries.en["common.next"]}" not found`);
    await act(async () => next.click());

    expect(mocks.usePayments.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2 });
    expect(container.textContent).toContain("PAY-101");

    // إعادة التصيير لا تغلق تبويب كل المدفوعات.
    await mountHarness("tenant-a", contractsA);
    expect(container.textContent).toContain("PAY-101");
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-2");
  });

  it("keeps ContractTabPanel allocated amounts intact", async () => {
    const contractsA = [makeContract("c-1", "CNT-1", "2024-01-01")];
    await mountHarness("tenant-a", contractsA);

    await openTab(container, dictionaries.en["contracts.monthlyPayments"]);
    expect(container.textContent).toContain("CPAY-1");
    expect(container.textContent).toContain("175");
  });

  it("hides cached contract payment rows and disables useContractPayments when canReadPayments is false", async () => {
    const contractsA = [makeContract("c-1", "CNT-1", "2024-01-01")];
    await mountHarness("tenant-a", contractsA, false);

    await openTab(container, dictionaries.en["contracts.monthlyPayments"]);
    expect(mocks.useContractPayments).toHaveBeenCalled();
    for (const call of mocks.useContractPayments.mock.calls) {
      expect(call[1]).toBe(false);
    }
    expect(container.textContent).not.toContain("CPAY-1");
    expect(container.textContent).not.toContain("500");
    expect(container.textContent).not.toContain("175");
  });

  it("resets to the new Renter's first oldest-first contract or wide view on Renter switch", async () => {
    const contractsA = [
      makeContract("a-1", "A-1", "2024-01-01"),
      makeContract("a-2", "A-2", "2025-01-01"),
    ];
    const contractsB = [
      makeContract("b-late", "B-2", "2026-01-01"),
      makeContract("b-first", "B-1", "2023-01-01"),
    ];

    await mountHarness("tenant-a", contractsA);
    await openTab(container, allPaymentsLabel);

    await mountHarness("tenant-b", contractsB);
    expect(mocks.onSelectedContractIdChange).toHaveBeenLastCalledWith("b-first");

    await mountHarness("tenant-c", []);
    expect(container.textContent).toContain(dictionaries.en["invoices.title"]);
  });

  it("keeps All payments open when the selected contract disappears and the parent clamps selection", async () => {
    const contractsTwo = [
      makeContract("c-2", "CNT-2", "2025-01-01"),
      makeContract("c-1", "CNT-1", "2024-01-01"),
    ];
    await mountHarness("tenant-a", contractsTwo, true, true);

    await openTab(container, "CNT-2");
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-2");

    await openTab(container, allPaymentsLabel);
    expect(container.textContent).toContain("PAY-1");
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-2");

    // بعد إزالة العقد الثاني يجب أن يبقى تبويب كل المدفوعات مفتوحاً مع انتقال شعار الأب للعقد الأول.
    await mountHarness("tenant-a", [makeContract("c-1", "CNT-1", "2024-01-01")], true, true);
    expect(container.textContent).toContain("PAY-1");
    expect(container.textContent).not.toContain("CPAY-1");
    expect(container.querySelector('[data-testid="parent-selected"]')?.textContent).toBe("c-1");
  });
});
