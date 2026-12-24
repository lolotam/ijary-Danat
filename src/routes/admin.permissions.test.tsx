/**
 * @vitest-environment jsdom
 *
 * اختبارات غلاف لوحة الإدارة `AdminLayout` لحالات فشل التحقّق من الصلاحيات
 * والانتظار قبل حسمها (PR B · السيناريوهان 4 و5 وFR-X1 إلى FR-X3).
 *
 * تتحقّق من عرض زر إعادة المحاولة داخل حاوية التنبيه عند الفشل، وأولوية الخطأ على
 * حالة الانتظار، ومنع إعادة التوجيه أو عرض المحتوى أثناء توقّف القراءة الأولى دون
 * اتصال، وبقاء بوابة غير الموظفين فعّالة بعد حسم الأدوار.
 */
import { act, type ComponentType } from "react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  from: vi.fn(),
  useAuth: vi.fn(),
  useSecondFactorGate: vi.fn(),
  permissionsRetry: vi.fn(),
  useRealPermissions: false,
  permissionsState: {
    roles: ["accountant"] as string[],
    isAdmin: false,
    isStaff: true,
    isLoading: false,
    isPending: false,
    error: null as Error | null,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => options,
  Outlet: () => <div data-testid="admin-outlet">Admin outlet content</div>,
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => mocks.useAuth(),
}));

vi.mock("@/auth/useSecondFactorGate", () => ({
  useSecondFactorGate: () => mocks.useSecondFactorGate(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: (table: string) => mocks.from(table) },
}));

vi.mock("@/hooks/usePermissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/usePermissions")>();
  return {
    ...actual,
    usePermissions: () =>
      mocks.useRealPermissions
        ? actual.usePermissions()
        : {
            roles: mocks.permissionsState.roles,
            isAdmin: mocks.permissionsState.isAdmin,
            isStaff: mocks.permissionsState.isStaff,
            can: () => false,
            canAny: () => false,
            isLoading: mocks.permissionsState.isLoading,
            isPending: mocks.permissionsState.isPending,
            error: mocks.permissionsState.error,
            retry: mocks.permissionsRetry,
          },
  };
});

vi.mock("@/components/account/AccountMenu", () => ({ AccountMenu: () => null }));
vi.mock("@/components/auth/SecondFactorScreen", () => ({ SecondFactorScreen: () => null }));
vi.mock("@/fns/mfaRecoveryCodes", () => ({ redeemMfaRecoveryCode: vi.fn() }));
vi.mock("@/hooks/useHostBrandName", () => ({ useHostBrandName: () => "IJARY Test" }));
vi.mock("@/components/auth/passwordChangeGuard", () => ({ requirePasswordChange: vi.fn() }));
vi.mock("@/components/ui/sidebar", () => ({
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarTrigger: () => null,
}));
vi.mock("@/components/admin/AdminSidebar", () => ({ AdminSidebar: () => null }));
vi.mock("@/components/admin/InboxBell", () => ({ InboxBell: () => null }));
vi.mock("@/components/admin/NoticesBell", () => ({ NoticesBell: () => null }));
vi.mock("@/components/admin/SubscriptionBanner", () => ({
  CompanySubscriptionBanner: () => null,
}));
vi.mock("@/components/admin/SupportSessionBanner", () => ({
  SupportSessionBanner: () => null,
}));
vi.mock("@/components/admin/WhatsappSessionBanner", () => ({
  WhatsappSessionBanner: () => null,
}));
vi.mock("@/components/BrandLogo", () => ({ BrandLogo: () => null }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));

const { Route } = await import("@/routes/admin");
const AdminLayout = (Route as unknown as { component: ComponentType }).component;

let container: HTMLDivElement;
let root: Root;

/**
 * محاكاة مبسّطة لمنشئ استعلام PostgREST تُعيد `this` لكل مرشّح وتُحلّ عند الانتظار.
 */
function stubQuery(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "order"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

/**
 * يركّب غلاف الإدارة بالإنجليزية داخل `QueryClientProvider` حقيقي.
 */
async function mountLayout(queryClient?: QueryClient): Promise<QueryClient> {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const client = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <AdminLayout />
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  return client;
}

/**
 * يبحث عن حاوية التنبيه `role="alert"` وبداخلها زر إعادة المحاولة بنص `common.retry`.
 */
function findAlertAndRetry() {
  const alert = container.querySelector<HTMLElement>('[role="alert"]');
  const retryLabel = dictionaries.en["common.retry"];
  const retryButton =
    [...(alert?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (btn) => btn.textContent?.trim() === retryLabel,
    ) ?? null;
  return { alert, retryButton };
}

/**
 * يتحقّق من عرض غلاف التحميل فقط دون محتوى الصفحة أو خطأ الصلاحيات.
 */
function expectLoadingShellOnly() {
  expect(container.querySelector('[role="status"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="admin-outlet"]')).toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
}

beforeEach(() => {
  onlineManager.setOnline(true);
  mocks.navigate.mockReset();
  mocks.from.mockReset();
  mocks.permissionsRetry.mockReset();
  mocks.useRealPermissions = false;
  mocks.useAuth.mockReset().mockReturnValue({
    user: { id: "user-1", email: "staff@example.test", user_metadata: { username: "staff" } },
    loading: false,
    signOut: vi.fn(),
  });
  mocks.useSecondFactorGate.mockReset().mockReturnValue("pass");
  mocks.permissionsState = {
    roles: ["accountant"],
    isAdmin: false,
    isStaff: true,
    isLoading: false,
    isPending: false,
    error: null,
  };
});

afterEach(() => {
  onlineManager.setOnline(true);
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("AdminLayout permission error and pending handling", () => {
  it("shows alert error with retry button on failed lookup and renders outlet after recovery", async () => {
    mocks.permissionsState.error = new Error("roles lookup failed");

    const client = await mountLayout();

    const { alert, retryButton } = findAlertAndRetry();
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain(dictionaries.en["common.error"]);
    expect(retryButton).not.toBeNull();
    expect(container.querySelector('[data-testid="admin-outlet"]')).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => retryButton!.click());
    expect(mocks.permissionsRetry).toHaveBeenCalledTimes(1);

    mocks.permissionsState.error = null;
    mocks.permissionsState.roles = ["accountant"];
    mocks.permissionsState.isStaff = true;
    await mountLayout(client);

    expect(container.querySelector('[data-testid="admin-outlet"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows error and retry instead of loading shell when both error and isPending are true", async () => {
    mocks.permissionsState.error = new Error("permissions lookup failed");
    mocks.permissionsState.isPending = true;

    await mountLayout();

    const { alert, retryButton } = findAlertAndRetry();
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain(dictionaries.en["common.error"]);
    expect(retryButton).not.toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[data-testid="admin-outlet"]')).toBeNull();
  });

  it("shows loading shell without navigating while the first roles read is paused offline", async () => {
    mocks.useRealPermissions = true;
    mocks.from.mockImplementation((table: string) => {
      if (table === "user_roles") {
        return stubQuery({ data: [{ role: "admin" }], error: null });
      }
      return stubQuery({ data: [], error: null });
    });

    // نحاكي انقطاع الاتصال قبل التركيب فتتوقف القراءة الأولى دون أن يصبح isLoading صحيحاً.
    onlineManager.setOnline(false);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountLayout(client);

    expectLoadingShellOnly();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();

    await act(async () => {
      onlineManager.setOnline(true);
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(client.isFetching()).toBe(0);
        expect(container.querySelector('[data-testid="admin-outlet"]')).not.toBeNull();
      });
    });

    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("redirects a settled non-staff user to the portal gate", async () => {
    mocks.permissionsState.roles = ["tenant"];
    mocks.permissionsState.isStaff = false;
    mocks.permissionsState.isLoading = false;
    mocks.permissionsState.isPending = false;
    mocks.permissionsState.error = null;

    await mountLayout();

    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/portal", search: {} });
    expect(container.querySelector('[data-testid="admin-outlet"]')).toBeNull();
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });
});
