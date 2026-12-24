/**
 * @vitest-environment jsdom
 *
 * اختبارات انحدار للحالة المعلّقة دون اتصال (`isPending: true, isLoading: false`)
 * في مكوّنات الإدارة الأربعة (Issue #28):
 * `InboxBell`، و`NoticesBell`، و`WorkflowsPanel`، و`AdminShopsSection`.
 *
 * عند انقطاع الاتصال يوقِف TanStack Query الاستعلام مؤقتاً فيكون
 * `isPending: true` بينما `isLoading: false`. الاعتماد على `isLoading` يسمح
 * بإطلاق استعلامات البيانات أو عرض «غير مصرح» قبل تحميل الصلاحيات.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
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
  leasingInquiriesEnabled: [] as Array<boolean | undefined>,
  gmailMessagesEnabled: [] as Array<boolean | undefined>,
  whatsappChatsEnabled: [] as Array<boolean | undefined>,
  noticesEnabled: [] as Array<boolean | undefined>,
  cronJobsEnabled: [] as Array<boolean | undefined>,
  landingBrandsEnabled: [] as Array<boolean | undefined>,
  landingMediaEnabled: [] as Array<boolean | undefined>,
  activeContractOptionsEnabled: [] as Array<boolean | undefined>,
  brandContractLinksEnabled: [] as Array<boolean | undefined>,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => mocks.permissions,
}));

vi.mock("@/hooks/useTenantMessages", () => ({
  useTenantMessages: (_params: unknown, enabled?: boolean) => {
    mocks.tenantMessagesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
  useContactInquiries: (_params: unknown, enabled?: boolean) => {
    mocks.contactInquiriesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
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

vi.mock("@/hooks/useNotices", () => ({
  useNotices: (enabled?: boolean) => {
    mocks.noticesEnabled.push(enabled);
    return { data: [], isLoading: false };
  },
  useMarkNoticeRead: () => ({ mutate: vi.fn() }),
}));

vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: (enabled?: boolean) => {
    mocks.cronJobsEnabled.push(enabled);
    return { data: [], isLoading: false, isError: false };
  },
  useSetCronJobActive: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/useNotificationTemplates", () => ({
  useNotificationTemplates: () => ({ data: [] }),
}));

vi.mock("@/hooks/useLandingSettings", () => ({
  useLeasingInquiries: (_params: unknown, enabled?: boolean) => {
    mocks.leasingInquiriesEnabled.push(enabled);
    return { data: { items: [], count: 0 }, isLoading: false };
  },
  useLandingBrands: (enabled?: boolean) => {
    mocks.landingBrandsEnabled.push(enabled);
    return { data: [] };
  },
  useLandingMedia: (_category: unknown, enabled?: boolean) => {
    mocks.landingMediaEnabled.push(enabled);
    return { data: [] };
  },
  useActiveContractOptions: (enabled?: boolean) => {
    mocks.activeContractOptionsEnabled.push(enabled);
    return { data: [] };
  },
  useBrandContractLinks: (enabled?: boolean) => {
    mocks.brandContractLinksEnabled.push(enabled);
    return { data: new Map<string, string[]>(), isSuccess: false };
  },
  useCreateBrand: () => ({ mutateAsync: vi.fn() }),
  useUpdateBrand: () => ({ mutateAsync: vi.fn() }),
  useDeleteBrand: () => ({ mutateAsync: vi.fn() }),
  useCreateLandingMedia: () => ({ mutateAsync: vi.fn() }),
  useUpdateLandingMedia: () => ({ mutateAsync: vi.fn() }),
  useSaveBrandContracts: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("@/components/admin/AddWorkflowDialog", () => ({ AddWorkflowDialog: () => null }));
vi.mock("@/components/admin/WorkflowTable", () => ({ WorkflowTable: () => null }));
vi.mock("@/components/admin/ImageSourceInput", () => ({ ImageSourceInput: () => null }));
vi.mock("@/components/admin/landing-page/BrandContractsField", () => ({
  BrandContractsField: () => null,
}));
vi.mock("@/components/admin/landing-page/ShopsTable", () => ({ ShopsTable: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));

const { InboxBell } = await import("@/components/admin/InboxBell");
const { NoticesBell } = await import("@/components/admin/NoticesBell");
const { WorkflowsPanel } = await import("@/components/admin/WorkflowsPanel");
const { AdminShopsSection } = await import("@/components/admin/landing-page/AdminBrandDialog");

const en = dictionaries.en;
const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

/**
 * يبني حالة الصلاحيات المعلّقة دون اتصال (`isPending: true, isLoading: false`).
 *
 * Mirrors TanStack Query's paused initial fetch when offline so gates that
 * inspect `isLoading` instead of `isPending` fail to guard queries or UI.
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
 * يركّب عنصر React داخل QueryClient ومزوّد الترجمة الإنجليزي.
 */
function mountNode(node: ReactNode): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider>{node}</I18nProvider>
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
  mocks.leasingInquiriesEnabled.length = 0;
  mocks.gmailMessagesEnabled.length = 0;
  mocks.whatsappChatsEnabled.length = 0;
  mocks.noticesEnabled.length = 0;
  mocks.cronJobsEnabled.length = 0;
  mocks.landingBrandsEnabled.length = 0;
  mocks.landingMediaEnabled.length = 0;
  mocks.activeContractOptionsEnabled.length = 0;
  mocks.brandContractLinksEnabled.length = 0;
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

describe("admin permission components while permissions are pending offline (Issue #28)", () => {
  it("InboxBell disables all inbox queries while isPending is true and isLoading is false", () => {
    mocks.permissions = pendingPermissions({ isStaff: true });
    mountNode(<InboxBell />);

    expectAllDisabled(mocks.tenantMessagesEnabled);
    expectAllDisabled(mocks.contactInquiriesEnabled);
    expectAllDisabled(mocks.leasingInquiriesEnabled);
    expectAllDisabled(mocks.gmailMessagesEnabled);
    expectAllDisabled(mocks.whatsappChatsEnabled);
  });

  it("NoticesBell disables useNotices while isPending is true and isLoading is false", () => {
    mocks.permissions = pendingPermissions({ isStaff: true });
    mountNode(<NoticesBell />);

    expectAllDisabled(mocks.noticesEnabled);
  });

  it("WorkflowsPanel renders loading instead of notAuthorized while permissions are pending", () => {
    mocks.permissions = pendingPermissions({ can: () => false });
    const container = mountNode(<WorkflowsPanel />);

    expect(container.textContent).toContain(en["common.loading"]);
    expect(container.textContent).not.toContain(en["common.notAuthorized"]);
    expectAllDisabled(mocks.cronJobsEnabled);
  });

  it("WorkflowsPanel keeps useCronJobs disabled while isPending is true even if can returns true", () => {
    mocks.permissions = pendingPermissions({ can: () => true });
    mountNode(<WorkflowsPanel />);

    expectAllDisabled(mocks.cronJobsEnabled);
  });

  it("AdminShopsSection keeps landing queries disabled while isPending is true even if canAny returns true", () => {
    mocks.permissions = pendingPermissions({ canAny: () => true });
    mountNode(<AdminShopsSection />);

    expectAllDisabled(mocks.landingBrandsEnabled);
    expectAllDisabled(mocks.landingMediaEnabled);
    expectAllDisabled(mocks.activeContractOptionsEnabled);
    expectAllDisabled(mocks.brandContractLinksEnabled);
  });
});
