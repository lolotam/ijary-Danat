/**
 * @vitest-environment jsdom
 *
 * يتحقق من قيود حماية المالك الأساسي على دور المستأجر في شاشة المستخدمين.
 *
 * Split out of `admin.settings.users.test.tsx` to keep both test files under
 * the repository size ceiling while preserving the PR #20 UI assertions.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  roles: [] as string[],
  user: {
    id: "owner-1",
    username: "owner",
    display_name: "Company Owner",
    email: "owner@example.com",
    phone: "",
    is_active: true,
    tenant_id: null as string | null,
    roles: ["admin"],
    is_company_owner: true,
  },
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => options,
}));
vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof import("@tanstack/react-start")>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/fns/deleteAppUser", () => ({ deleteAppUser: vi.fn() }));
vi.mock("@/fns/createAppUser", () => ({ createAppUser: vi.fn() }));
vi.mock("@/fns/updateAppUser", () => ({ updateAppUser: vi.fn() }));
vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => ({ user: { id: "admin-1" } }),
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    can: mocks.can,
    canAny: (codes: string[]) => codes.some((code) => mocks.can(code)),
    roles: mocks.roles,
    isAdmin: mocks.roles.includes("admin"),
    isLoading: false,
    error: null,
  }),
}));
vi.mock("@/hooks/useTenants", () => ({
  useTenants: () => ({ data: { items: [] } }),
}));
vi.mock("@/hooks/useUserTenants", () => ({
  useUserTenants: () => ({ data: new Map<string, string[]>(), refetch: vi.fn() }),
  useSetUserTenants: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useUsers", () => ({
  useUsersWithRoles: () => ({
    data: { items: [mocks.user], count: 1 },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
  useAllTenantUsers: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
  useGrantRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetUserActive: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetUserTenant: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/components/admin/AssignTenantsDialog", () => ({ AssignTenantsDialog: () => null }));
vi.mock("@/components/admin/TenantMultiSelect", () => ({ TenantMultiSelect: () => null }));
vi.mock("@/components/admin/TenantPicker", () => ({ TenantPicker: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const { Route } = await import("@/routes/admin.settings.users");
const UsersPage = (Route as unknown as { component: () => ReactNode }).component;

const en = dictionaries.en;
let container: HTMLDivElement;
let root: Root;

/**
 * يركّب شاشة المستخدمين داخل مزوّد الترجمة.
 */
function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider>
        <UsersPage />
      </I18nProvider>,
    ),
  );
}

/**
 * ينتظر استقرار التأثيرات والوعود بعد تفاعل.
 */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

/**
 * يرجّع آخر زر يحمل النص المطلوب — أزرار الحوارات تُرسم بعد الصفحة.
 */
function lastButton(text: string): HTMLButtonElement {
  const matches = [...document.querySelectorAll("button")].filter((b) =>
    b.textContent?.includes(text),
  );
  if (!matches.length) throw new Error(`No button with text "${text}"`);
  return matches[matches.length - 1] as HTMLButtonElement;
}

/**
 * يفتح قائمة الأدوار داخل حوار منح الدور ويعيد نصوص الخيارات المعروضة.
 */
async function readGrantRoleOptions(): Promise<Array<string | null>> {
  await act(async () => lastButton(en["users.grantRole"]).click());
  await settle();
  const trigger = document.querySelector('[role="dialog"] [role="combobox"]') as HTMLElement | null;
  if (!trigger) throw new Error("role select trigger not found");
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await settle();
  return [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent);
}

beforeEach(() => {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  // jsdom lacks the pointer-capture and layout APIs Radix calls.
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
  }
  window.HTMLElement.prototype.scrollIntoView = () => {};
  mocks.can.mockReset().mockReturnValue(true);
  mocks.roles = ["admin"];
  mocks.user = {
    id: "owner-1",
    username: "owner",
    display_name: "Company Owner",
    email: "owner@example.com",
    phone: "",
    is_active: true,
    tenant_id: null,
    roles: ["admin"],
    is_company_owner: true,
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("users settings screen: primary owner tenant-role protection", () => {
  it("excludes the tenant role from Grant Role options for the primary owner when viewed by another admin, while keeping it for the owner", async () => {
    mount();
    await settle();

    const otherAdminOptions = await readGrantRoleOptions();
    expect(otherAdminOptions).toContain(en["roles.accountant"]);
    expect(otherAdminOptions).not.toContain(en["roles.tenant"]);

    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();

    mocks.user = { ...mocks.user, id: "admin-1" };
    mount();
    await settle();

    const ownerOptions = await readGrantRoleOptions();
    expect(ownerOptions).toContain(en["roles.tenant"]);
  });

  it("hides the tenant role revoke button for the primary owner when viewed by another admin, while keeping it for the owner", async () => {
    mocks.user = { ...mocks.user, roles: ["admin", "tenant"] };

    mount();
    await settle();

    const revokeTenantLabel = `${en["users.revoke"]} ${en["roles.tenant"]}`;
    expect(document.querySelector(`[aria-label="${revokeTenantLabel}"]`)).toBeNull();

    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();

    mocks.user = { ...mocks.user, id: "admin-1" };
    mount();
    await settle();

    expect(document.querySelector(`[aria-label="${revokeTenantLabel}"]`)).not.toBeNull();
  });
});
