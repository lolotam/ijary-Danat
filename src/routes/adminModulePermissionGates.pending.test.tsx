/**
 * @vitest-environment jsdom
 *
 * اختبارات انحدار للحالة المعلّقة دون اتصال (`isPending: true, isLoading: false`)
 * في مسارات الوحدات الثمانية (Issue #28):
 * `admin.contracts_.builder`، و`admin.contracts_.$id.closeout`، و`admin.contracts`،
 * و`admin.inbox`، و`admin.maintenance.index`، و`admin.properties.index`،
 * و`admin.tenants.index`، و`admin.units.index`.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockPermissions {
  isLoading: boolean;
  isPending: boolean;
  error: Error | null;
  isStaff: boolean;
  isAdmin: boolean;
  can: () => boolean;
  canAny: () => boolean;
}

const mocks = vi.hoisted(() => ({
  permissions: {
    isLoading: false,
    isPending: true,
    error: null,
    isStaff: true,
    isAdmin: false,
    can: () => false,
    canAny: () => false,
  } as MockPermissions,
  tenantMessagesEnabled: [] as Array<boolean | undefined>,
  contactInquiriesEnabled: [] as Array<boolean | undefined>,
  gmailMessagesEnabled: [] as Array<boolean | undefined>,
  whatsappChatsEnabled: [] as Array<boolean | undefined>,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    useParams: () => ({ id: "3f1d2c4e-8a6b-4d5f-9e0a-1b2c3d4e5f60" }),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => mocks.permissions,
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useCardVisibility", () => ({
  useCardVisibility: () => ({ isCardVisible: () => true, isLoading: false, error: null }),
}));
vi.mock("@/hooks/useCompany", () => ({ useCompany: () => ({ data: null, isLoading: false }) }));
vi.mock("@/hooks/useContracts", () => ({
  primaryProperty: () => null,
  primaryUnit: () => null,
  useContract: () => ({ data: null, isLoading: false, error: null }),
  useContractUnits: () => ({ data: [] }),
  useContracts: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
  useContractExport: () => ({ data: { items: [], truncated: false } }),
  useContractsSummary: () => ({ data: null }),
  useCreateContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTerminateContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRenewContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useContractRelations", () => ({
  useContractUnits: () => ({ data: [] }),
}));
vi.mock("@/hooks/useContractCloseouts", () => ({
  useCloseOutContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCloseoutPreview: () => ({ data: null, isLoading: false, error: null }),
  useContractCloseout: () => ({ data: null }),
  useRestoreContract: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useInvoices", () => ({
  useInvoices: () => ({ data: { items: [], count: 0 }, isLoading: false }),
}));
vi.mock("@/hooks/useIntegrationVisibility", () => ({
  useIntegrationVisibility: () => ({ isVisible: () => true, isLoading: false }),
}));
vi.mock("@/hooks/useTenantMessages", () => ({
  tenantMessageAttachmentUrl: vi.fn(),
  useTenantMessages: (_params: unknown, enabled?: boolean) => {
    mocks.tenantMessagesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
  useContactInquiries: (_params: unknown, enabled?: boolean) => {
    mocks.contactInquiriesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
  useUpdateTenantMessageStatus: () => ({ mutateAsync: vi.fn() }),
  useUpdateContactInquiryStatus: () => ({ mutateAsync: vi.fn() }),
  useDeleteTenantMessages: () => ({ mutateAsync: vi.fn() }),
  useDeleteContactInquiries: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useLandingSettings", () => ({
  useLeasingInquiries: () => ({ data: { items: [], count: 0 }, isLoading: false }),
  useDeleteLeasingInquiries: () => ({ mutateAsync: vi.fn() }),
  useUpdateLeasingInquiry: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useGmailMessages", () => ({
  useGmailMessages: (_params: unknown, enabled?: boolean) => {
    mocks.gmailMessagesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
}));
vi.mock("@/hooks/useWhatsAppInbox", () => ({
  useWhatsAppChats: (enabled?: boolean) => {
    mocks.whatsappChatsEnabled.push(enabled);
    return { data: [], isLoading: false };
  },
}));
vi.mock("@/components/admin/inbox/useGmailInbox", () => ({
  useGmailInbox: () => ({
    messages: [],
    isLoading: false,
    error: null,
  }),
}));
vi.mock("@/hooks/useBuildings", () => ({
  useBuildings: () => ({ data: { items: [], count: 0 } }),
}));
vi.mock("@/hooks/useMaintenance", () => ({
  useMaintenanceRequests: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
  useMaintenanceExport: () => ({ data: { items: [] } }),
  useCreateMaintenanceRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateMaintenanceRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteMaintenanceRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useProperties", () => ({
  useProperties: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
  usePropertyExport: () => ({ data: { items: [] } }),
  useCreateProperty: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateProperty: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteProperty: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useTenants", () => ({
  useTenant: () => ({ data: undefined }),
  useTenants: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
  useTenantExport: () => ({ data: { items: [], truncated: false } }),
  useTenantsSummary: () => ({ data: null }),
  useTenantIdsWithDocuments: () => ({ data: new Set<string>() }),
  useDeleteTenant: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetTenantBlocked: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useUnits", () => ({
  useUnits: () => ({ data: { items: [], count: 0 }, isLoading: false, error: null }),
  useUnitsForProperties: () => ({ data: [] }),
  useUnitExport: () => ({ data: { items: [] } }),
  useDeleteUnit: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useUnitsSummary", () => ({ useUnitsSummary: () => ({ data: null }) }));
vi.mock("@/hooks/useActiveContractRent", () => ({
  useActiveContractRent: () => ({ data: null }),
  useActiveContractRents: () => ({ data: new Map() }),
}));
vi.mock("@/hooks/useOptionLists", () => ({
  useCatalogueLabel: () => (v: string) => v,
  useListDrivenOptions: () => [],
  useOptionListItemsByCode: () => ({ data: [] }),
}));
vi.mock("posthog-js/react", () => ({ usePostHog: () => ({ capture: vi.fn() }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("@/components/admin/inbox/LeadsTable", () => ({ LeadsTable: () => null }));
vi.mock("@/components/admin/inbox/TenantMessagesTable", () => ({
  TenantMessagesTable: () => null,
}));
vi.mock("@/components/admin/inbox/VisitorMessagesTable", () => ({
  VisitorMessagesTable: () => null,
}));
vi.mock("@/components/admin/whatsapp/WhatsAppInboxTab", () => ({
  WhatsAppInboxTab: () => null,
}));
vi.mock("@/components/admin/inbox/GmailTabPanel", () => ({
  GmailOverlays: () => null,
  GmailTabPanel: () => null,
}));
vi.mock("@/components/admin/contracts/ConcessionsDialog", () => ({
  ConcessionsDialog: () => null,
}));
vi.mock("@/components/admin/contracts/ContractFiltersBar", () => ({
  ContractFiltersBar: () => null,
}));
vi.mock("@/components/admin/contracts/ContractFormDialog", () => ({
  ContractFormDialog: () => null,
}));
vi.mock("@/components/admin/contracts/ContractRestoreDialog", () => ({
  ContractRestoreDialog: () => null,
}));
vi.mock("@/components/admin/contracts/ContractsTable", () => ({ ContractsTable: () => null }));
vi.mock("@/components/admin/contracts/ContractBuilderForm", () => ({
  ContractBuilderForm: () => null,
}));
vi.mock("@/components/admin/contracts/ContractPreview", () => ({ ContractPreview: () => null }));
vi.mock("@/components/admin/tenants/TenantFiltersBar", () => ({ TenantFiltersBar: () => null }));
vi.mock("@/components/admin/tenants/TenantFormDialog", () => ({ TenantFormDialog: () => null }));
vi.mock("@/components/admin/tenants/TenantsTable", () => ({ TenantsTable: () => null }));
vi.mock("@/components/admin/properties/PropertyCards", () => ({ PropertyCards: () => null }));
vi.mock("@/components/admin/UnitFormDialog", () => ({ UnitFormDialog: () => null }));
vi.mock("@/components/admin/CsvImportDialog", () => ({ CsvImportDialog: () => null }));

const builderRoute = await import("@/routes/admin.contracts_.builder");
const closeoutRoute = await import("@/routes/admin.contracts_.$id.closeout");
const contractsRoute = await import("@/routes/admin.contracts");
const inboxRoute = await import("@/routes/admin.inbox");
const maintenanceRoute = await import("@/routes/admin.maintenance.index");
const propertiesRoute = await import("@/routes/admin.properties.index");
const tenantsRoute = await import("@/routes/admin.tenants.index");
const unitsRoute = await import("@/routes/admin.units.index");

/** يستخرج مكوّن الصفحة من كائن المسار المخصّص للاختبار. */
function routeComponent(mod: { Route: unknown }): ComponentType {
  return (mod.Route as { component: ComponentType }).component;
}

const en = dictionaries.en;
const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

/**
 * يبني حالة الصلاحيات المعلّقة دون اتصال (`isPending: true, isLoading: false`).
 */
function pendingPermissions(overrides: Partial<MockPermissions> = {}): MockPermissions {
  return {
    isLoading: false,
    isPending: true,
    error: null,
    isStaff: true,
    isAdmin: false,
    can: () => false,
    canAny: () => false,
    ...overrides,
  };
}

/**
 * يركّب شاشة مسار داخل QueryClient ومزوّد الترجمة الإنجليزي.
 */
function mountRoute(Component: ComponentType): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <Component />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  roots.push({ root, container });
  return container;
}

/**
 * يتحقّق أن كل استدعاءات خطّاف الاستعلام مرّرت `enabled === false` دون الاعتماد على عدد عمليات الرسم.
 */
function expectAllDisabled(calls: Array<boolean | undefined>): void {
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((enabled) => enabled === false)).toBe(true);
}

beforeEach(() => {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  mocks.permissions = pendingPermissions();
  mocks.tenantMessagesEnabled.length = 0;
  mocks.contactInquiriesEnabled.length = 0;
  mocks.gmailMessagesEnabled.length = 0;
  mocks.whatsappChatsEnabled.length = 0;
});

afterEach(() => {
  while (roots.length) {
    const { root, container } = roots.pop()!;
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

const moduleRoutes = [
  { name: "admin.contracts_.builder", Component: routeComponent(builderRoute), isStaff: true },
  {
    name: "admin.contracts_.$id.closeout",
    Component: routeComponent(closeoutRoute),
    isStaff: true,
  },
  { name: "admin.contracts", Component: routeComponent(contractsRoute), isStaff: true },
  { name: "admin.inbox", Component: routeComponent(inboxRoute), isStaff: false },
  { name: "admin.maintenance.index", Component: routeComponent(maintenanceRoute), isStaff: true },
  { name: "admin.properties.index", Component: routeComponent(propertiesRoute), isStaff: true },
  { name: "admin.tenants.index", Component: routeComponent(tenantsRoute), isStaff: true },
  { name: "admin.units.index", Component: routeComponent(unitsRoute), isStaff: true },
];

describe("module route permission gates while pending offline (Issue #28)", () => {
  it.each(moduleRoutes)(
    "$name renders loading instead of notAuthorized/forbidden while isPending is true and isLoading is false",
    ({ Component, isStaff }) => {
      mocks.permissions = pendingPermissions({ isStaff, can: () => false, canAny: () => false });
      const container = mountRoute(Component);

      expect(container.textContent).toContain(en["common.loading"]);
      expect(container.textContent).not.toContain(en["common.notAuthorized"]);
      expect(container.textContent).not.toContain(en["common.forbidden"]);
    },
  );

  it("admin.inbox disables staffEnabled queries and shows loading while isPending is true", () => {
    mocks.permissions = pendingPermissions({ isStaff: true });
    const container = mountRoute(routeComponent(inboxRoute));

    expect(container.textContent).toContain(en["common.loading"]);
    expectAllDisabled(mocks.tenantMessagesEnabled);
    expectAllDisabled(mocks.contactInquiriesEnabled);
    expectAllDisabled(mocks.gmailMessagesEnabled);
    expectAllDisabled(mocks.whatsappChatsEnabled);
  });
});
