/**
 * @vitest-environment jsdom
 *
 * اختبارات انحدار للحالة المعلّقة دون اتصال (`isPending: true, isLoading: false`)
 * وترتيب أولوية `error` قبل `isPending` في مسارات الإعدادات وسجل التدقيق (Issue #28):
 * `admin.audit`، و`admin.settings.backup`، و`admin.settings.cards`، و`admin.settings.index`،
 * و`admin.settings.integrations`، و`admin.settings.landing-page`، و`admin.settings.lists`،
 * و`admin.settings.users`.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentType } from "react";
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
  roles: string[];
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
    roles: [],
    can: () => false,
    canAny: () => false,
  } as MockPermissions,
  auditLogsEnabled: [] as Array<boolean | undefined>,
  companyEnabled: [] as Array<boolean | undefined>,
  gmailConnectionEnabled: [] as Array<boolean | undefined>,
  landingSettingsEnabled: [] as Array<boolean | undefined>,
  landingSectionsEnabled: [] as Array<boolean | undefined>,
  landingSlidesEnabled: [] as Array<boolean | undefined>,
  landingMediaEnabled: [] as Array<boolean | undefined>,
  usersWithRolesEnabled: [] as Array<boolean | undefined>,
  allTenantUsersEnabled: [] as Array<boolean | undefined>,
  userTenantsEnabled: [] as Array<boolean | undefined>,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof import("@tanstack/react-start")>()),
  useServerFn: (fn: unknown) => fn,
}));

vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => ({ user: { id: "admin-1" } }),
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => mocks.permissions,
}));

vi.mock("@/hooks/useAuditLogs", () => ({
  useAuditLogs: (_page: unknown, _pageSize: unknown, _filters: unknown, enabled?: boolean) => {
    mocks.auditLogsEnabled.push(enabled);
    return { data: { rows: [], count: 0 }, isLoading: false, error: null };
  },
}));

vi.mock("@/hooks/useBackups", () => ({
  useBackupList: () => ({ data: [], error: null }),
}));

vi.mock("@/hooks/useCardVisibility", () => ({
  useCardVisibility: () => ({ isCardVisible: () => true, isLoading: false, error: null }),
  useSetCardVisibility: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useCompany", () => ({
  useCompany: (enabled?: boolean) => {
    mocks.companyEnabled.push(enabled);
    return { data: null, isLoading: false, error: null };
  },
  useUpdateCompany: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useGmailConnection", () => ({
  useGmailConnection: (enabled?: boolean) => {
    mocks.gmailConnectionEnabled.push(enabled);
    return { data: null, isLoading: false };
  },
  useConnectGmail: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDisconnectGmail: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRunGmailSync: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useIntegrationVisibility", () => ({
  useIntegrationVisibility: () => ({ isVisible: () => true, isLoading: false }),
}));

vi.mock("@/hooks/useLandingSettings", () => ({
  useLandingSettings: (_lang: unknown, enabled?: boolean) => {
    mocks.landingSettingsEnabled.push(enabled);
    return { data: null, isLoading: false };
  },
  useLandingSections: (enabled?: boolean) => {
    mocks.landingSectionsEnabled.push(enabled);
    return { data: [], isLoading: false };
  },
  useLandingSlides: (enabled?: boolean) => {
    mocks.landingSlidesEnabled.push(enabled);
    return { data: [], isLoading: false };
  },
  useLandingMedia: (_category: unknown, enabled?: boolean) => {
    mocks.landingMediaEnabled.push(enabled);
    return { data: [], isLoading: false };
  },
}));

vi.mock("@/hooks/useOptionLists", () => ({
  useOptionLists: () => ({ data: [] }),
}));

vi.mock("@/hooks/useTenants", () => ({
  useTenants: () => ({ data: { items: [] } }),
}));

vi.mock("@/hooks/useUserTenants", () => ({
  useUserTenants: (enabled?: boolean) => {
    mocks.userTenantsEnabled.push(enabled);
    return { data: new Map<string, string[]>(), refetch: vi.fn() };
  },
  useSetUserTenants: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useUsers", () => ({
  useUsersWithRoles: (_params: unknown, enabled?: boolean) => {
    mocks.usersWithRolesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false, error: null, refetch: vi.fn() };
  },
  useAllTenantUsers: (enabled?: boolean) => {
    mocks.allTenantUsersEnabled.push(enabled);
    return { data: [], isLoading: false, error: null, refetch: vi.fn() };
  },
  useGrantRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetUserActive: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetUserTenant: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/fns/createAppUser", () => ({ createAppUser: vi.fn() }));
vi.mock("@/fns/updateAppUser", () => ({ updateAppUser: vi.fn() }));
vi.mock("@/fns/deleteAppUser", () => ({ deleteAppUser: vi.fn() }));
vi.mock("@/components/admin/audit/AuditFiltersPanel", () => ({ AuditFiltersPanel: () => null }));
vi.mock("@/components/admin/LogRetentionCard", () => ({ LogRetentionCard: () => null }));
vi.mock("@/components/admin/backup/BackupHeroCard", () => ({ BackupHeroCard: () => null }));
vi.mock("@/components/admin/backup/AutoBackupCard", () => ({ AutoBackupCard: () => null }));
vi.mock("@/components/admin/backup/BackupList", () => ({ BackupList: () => null }));
vi.mock("@/components/admin/settings/FailedJobsCard", () => ({ FailedJobsCard: () => null }));
vi.mock("@/components/admin/settings/CompanySettingsForm", () => ({ SettingsForm: () => null }));
vi.mock("@/components/admin/settings/UsageCard", () => ({ UsageCard: () => null }));
vi.mock("@/components/admin/settings/PaymentGatewayCard", () => ({
  PaymentGatewayCard: () => null,
}));
vi.mock("@/components/admin/settings/WhatsAppCard", () => ({ WhatsAppCard: () => null }));
vi.mock("@/components/admin/landing-page/AdminBrandDialog", () => ({
  AdminShopsSection: () => null,
}));
vi.mock("@/components/admin/landing-page/CompanyContactForm", () => ({
  CompanyContactForm: () => null,
}));
vi.mock("@/components/admin/landing-page/GalleryPanel", () => ({ GalleryPanel: () => null }));
vi.mock("@/components/admin/landing-page/LandingTextForm", () => ({
  LandingTextForm: () => null,
}));
vi.mock("@/components/admin/landing-page/SectionsPanel", () => ({ SectionsPanel: () => null }));
vi.mock("@/components/admin/landing-page/SlidesPanel", () => ({ SlidesPanel: () => null }));
vi.mock("@/components/admin/ImageSourceInput", () => ({ ImageSourceInput: () => null }));
vi.mock("@/components/admin/settings/ExpenseCategoriesPanel", () => ({
  ExpenseCategoriesPanel: () => null,
}));
vi.mock("@/components/admin/settings/ListItemsPanel", () => ({ ListItemsPanel: () => null }));
vi.mock("@/components/admin/AssignTenantsDialog", () => ({ AssignTenantsDialog: () => null }));
vi.mock("@/components/admin/TenantMultiSelect", () => ({ TenantMultiSelect: () => null }));
vi.mock("@/components/admin/TenantPicker", () => ({ TenantPicker: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));

const auditRoute = await import("@/routes/admin.audit");
const backupRoute = await import("@/routes/admin.settings.backup");
const cardsRoute = await import("@/routes/admin.settings.cards");
const settingsIndexRoute = await import("@/routes/admin.settings.index");
const integrationsRoute = await import("@/routes/admin.settings.integrations");
const landingPageRoute = await import("@/routes/admin.settings.landing-page");
const listsRoute = await import("@/routes/admin.settings.lists");
const usersRoute = await import("@/routes/admin.settings.users");

/** يستخرج مكوّن الصفحة من كائن المسار المخصّص للاختبار. */
function routeComponent(mod: { Route: unknown }): ComponentType {
  return (mod.Route as { component: ComponentType }).component;
}

const en = dictionaries.en;
const roots: Array<{ root: Root; container: HTMLDivElement; render: () => void }> = [];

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
    roles: [],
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
  /** يعيد الرسم مع المزوّدات نفسها حتى تبقى حالة التبويب بين التحديثات. */
  const render = () => {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider>
            <Component />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  };
  render();
  roots.push({ root, container, render });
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
  mocks.auditLogsEnabled.length = 0;
  mocks.companyEnabled.length = 0;
  mocks.gmailConnectionEnabled.length = 0;
  mocks.landingSettingsEnabled.length = 0;
  mocks.landingSectionsEnabled.length = 0;
  mocks.landingSlidesEnabled.length = 0;
  mocks.landingMediaEnabled.length = 0;
  mocks.usersWithRolesEnabled.length = 0;
  mocks.allTenantUsersEnabled.length = 0;
  mocks.userTenantsEnabled.length = 0;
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

const settingsAndAuditRoutes = [
  { name: "admin.audit", Component: routeComponent(auditRoute) },
  { name: "admin.settings.backup", Component: routeComponent(backupRoute) },
  { name: "admin.settings.cards", Component: routeComponent(cardsRoute) },
  { name: "admin.settings.index", Component: routeComponent(settingsIndexRoute) },
  { name: "admin.settings.integrations", Component: routeComponent(integrationsRoute) },
  { name: "admin.settings.landing-page", Component: routeComponent(landingPageRoute) },
  { name: "admin.settings.lists", Component: routeComponent(listsRoute) },
  { name: "admin.settings.users", Component: routeComponent(usersRoute) },
];

describe("settings & audit permission gates while pending offline (Issue #28)", () => {
  it.each(settingsAndAuditRoutes)(
    "$name renders loading instead of notAuthorized while isPending is true and isLoading is false",
    ({ Component }) => {
      mocks.permissions = pendingPermissions({ can: () => false, canAny: () => false });
      const container = mountRoute(Component);

      expect(container.textContent).toContain(en["common.loading"]);
      expect(container.textContent).not.toContain(en["common.notAuthorized"]);
      expect(container.textContent).not.toContain(en["common.forbidden"]);
    },
  );

  it("admin.audit keeps useAuditLogs disabled while isPending is true even if can returns true", () => {
    mocks.permissions = pendingPermissions({ can: () => true });
    mountRoute(routeComponent(auditRoute));

    expectAllDisabled(mocks.auditLogsEnabled);
  });

  it("admin.settings.index keeps useCompany disabled while isPending is true even if can returns true", () => {
    mocks.permissions = pendingPermissions({ can: () => true });
    mountRoute(routeComponent(settingsIndexRoute));

    expectAllDisabled(mocks.companyEnabled);
  });

  it("admin.settings.integrations keeps useGmailConnection disabled while isPending is true even if can returns true", () => {
    mocks.permissions = pendingPermissions({ can: () => true });
    mountRoute(routeComponent(integrationsRoute));

    expectAllDisabled(mocks.gmailConnectionEnabled);
  });

  it("admin.settings.landing-page keeps landing queries disabled while isPending is true even if canAny returns true", () => {
    mocks.permissions = pendingPermissions({ canAny: () => true });
    mountRoute(routeComponent(landingPageRoute));

    expectAllDisabled(mocks.landingSettingsEnabled);
    expectAllDisabled(mocks.landingSectionsEnabled);
    expectAllDisabled(mocks.landingSlidesEnabled);
    expectAllDisabled(mocks.landingMediaEnabled);
    expectAllDisabled(mocks.companyEnabled);
  });

  it("admin.settings.users keeps user queries disabled while isPending is true even if can returns true", () => {
    mocks.permissions = pendingPermissions({ can: () => true });
    mountRoute(routeComponent(usersRoute));

    expectAllDisabled(mocks.usersWithRolesEnabled);
    expectAllDisabled(mocks.allTenantUsersEnabled);
    expectAllDisabled(mocks.userTenantsEnabled);
  });

  it("disables the open renters tab query when permissions become pending again (Issue #41)", () => {
    mocks.permissions = pendingPermissions({ isPending: false, can: () => true });
    const container = mountRoute(routeComponent(usersRoute));
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (element) => element.textContent === en["users.tab.tenants"],
    );
    if (!tab) throw new Error("tenants tab trigger not found");
    act(() => tab.focus());

    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(mocks.allTenantUsersEnabled.at(-1)).toBe(true);

    mocks.allTenantUsersEnabled.length = 0;
    mocks.permissions.isPending = true;
    roots.at(-1)!.render();

    expectAllDisabled(mocks.allTenantUsersEnabled);
  });
});

describe("error before pending precedence (Issue #28)", () => {
  const errorBeforePendingRoutes = [
    { name: "admin.audit", Component: routeComponent(auditRoute) },
    { name: "admin.settings.index", Component: routeComponent(settingsIndexRoute) },
    { name: "admin.settings.users", Component: routeComponent(usersRoute) },
  ];

  it.each(errorBeforePendingRoutes)(
    "$name renders error instead of loading when permissions.error and isPending are both set",
    ({ Component }) => {
      mocks.permissions = pendingPermissions({
        isLoading: true,
        isPending: true,
        error: new Error("perm load failed"),
        can: () => false,
      });
      const container = mountRoute(Component);

      expect(container.textContent).toContain(en["common.error"]);
      expect(container.textContent).not.toContain(en["common.loading"]);
    },
  );
});
