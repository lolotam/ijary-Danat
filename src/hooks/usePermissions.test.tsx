/**
 * @vitest-environment jsdom
 *
 * اختبارات خطاف الصلاحيات `usePermissions` — خاصة حقل `retry` الجديد والحقول القائمة.
 *
 * تستخدم `QueryClient` حقيقياً مع تعطيل إعادة المحاولة التلقائية، وتحاكي فقط حدود
 * النظام (`AuthProvider` وعميل Supabase) للتحقّق من سلوك الاستعلامين وإعادة المحاولة.
 */
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PERMISSIONS } from "@/lib/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const from = vi.fn();
const useAuth = vi.fn();

vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => useAuth(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: (table: string) => from(table) },
}));

const { usePermissions } = await import("@/hooks/usePermissions");

type PermissionsResult = ReturnType<typeof usePermissions>;

/** محاكاة مبسّطة لمنشئ استعلام PostgREST تُعيد `this` لكل مرشّح وتُحلّ عند الانتظار. */
function stubQuery(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "order"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

/**
 * ينتظر داخل `act` حتى يتوقف `QueryClient` عن أي جلب نشط ويستقرّ `isLoading` والشرط الاختياري.
 *
 * Checking `isFetching() === 0` alone can pass before TanStack Query's batched
 * notification commits the new snapshot to React (for example during a
 * background refetch where `isLoading` stays `false`, or between `roles`
 * resolving and the dependent `permissions` query starting).
 */
async function waitForIdle(queryClient: QueryClient, check?: () => void): Promise<void> {
  await act(async () => {
    await vi.waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
      expect(latest.isLoading).toBe(false);
      check?.();
    });
  });
}

let container: HTMLDivElement;
let root: Root;
let latest: PermissionsResult;

/** مكوّن اختباري يلتقط آخر قيمة يُعيدها `usePermissions`. */
function Probe() {
  latest = usePermissions() as PermissionsResult;
  return null;
}

/** يركّب `usePermissions` داخل `QueryClientProvider` حقيقي مع تعطيل إعادة المحاولة التلقائية. */
async function mountHook(queryClient: QueryClient): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await waitForIdle(queryClient);
}

/** يحسب عدد الاستدعاءات المرسلة إلى جدول معيّن منذ آخر مسح. */
function tableCalls(table: string): number {
  return from.mock.calls.filter(([name]) => name === table).length;
}

beforeEach(() => {
  from.mockReset();
  useAuth.mockReset().mockReturnValue({ user: { id: "user-1" } });
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
});

describe("usePermissions retry and core fields", () => {
  it("never queries permissions when roles fail and retries only the roles query", async () => {
    const rolesError = new Error("roles boom");
    from.mockImplementation((table: string) => {
      if (table === "user_roles") return stubQuery({ data: null, error: rolesError });
      return stubQuery({ data: [], error: null });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountHook(queryClient);

    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBe(rolesError);
    expect(latest.isAdmin).toBe(false);
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(false);
    expect(tableCalls("user_roles")).toBe(1);
    expect(tableCalls("role_permissions")).toBe(0);

    await act(async () => {
      await latest.retry();
    });

    expect(tableCalls("user_roles")).toBe(2);
    expect(tableCalls("role_permissions")).toBe(0);
    expect(latest.error).toBe(rolesError);
  });

  it("retries only the permissions query when roles succeeded and permissions failed", async () => {
    const permsError = new Error("perms boom");
    let failPerms = true;
    from.mockImplementation((table: string) => {
      if (table === "user_roles") {
        return stubQuery({ data: [{ role: "accountant" }], error: null });
      }
      if (failPerms) return stubQuery({ data: null, error: permsError });
      return stubQuery({ data: [{ permission_code: PERMISSIONS.TENANTS_READ }], error: null });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountHook(queryClient);

    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBe(permsError);
    expect(latest.isAdmin).toBe(false);
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(false);
    expect(tableCalls("user_roles")).toBe(1);
    expect(tableCalls("role_permissions")).toBe(1);

    failPerms = false;
    await act(async () => {
      await latest.retry();
    });
    await waitForIdle(queryClient, () => expect(latest.error).toBeNull());

    expect(tableCalls("user_roles")).toBe(1);
    expect(tableCalls("role_permissions")).toBe(2);
    expect(latest.error).toBeNull();
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(true);
    expect(latest.can(PERMISSIONS.PAYMENTS_READ)).toBe(false);
  });

  it("refetches roles when a background refresh of roles fails while roles are cached", async () => {
    let rolesShouldFail = false;
    from.mockImplementation((table: string) => {
      if (table === "user_roles") {
        return rolesShouldFail
          ? stubQuery({ data: null, error: new Error("refresh failed") })
          : stubQuery({ data: [{ role: "accountant" }], error: null });
      }
      return stubQuery({ data: [{ permission_code: PERMISSIONS.TENANTS_READ }], error: null });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountHook(queryClient);

    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBeNull();
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(true);

    rolesShouldFail = true;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["my-roles", "user-1"] });
    });
    await waitForIdle(queryClient, () => expect(latest.error).toBeInstanceOf(Error));

    expect(latest.error).toBeInstanceOf(Error);
    expect(latest.isAdmin).toBe(false);

    const rolesBeforeRetry = tableCalls("user_roles");
    const permsBeforeRetry = tableCalls("role_permissions");

    rolesShouldFail = false;
    await act(async () => {
      await latest.retry();
    });
    await waitForIdle(queryClient, () => expect(latest.error).toBeNull());

    expect(tableCalls("user_roles")).toBe(rolesBeforeRetry + 1);
    expect(tableCalls("role_permissions")).toBe(permsBeforeRetry);
    expect(latest.error).toBeNull();
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(true);
  });

  it("never queries permissions when roles include admin", async () => {
    from.mockImplementation((table: string) => {
      if (table === "user_roles") {
        return stubQuery({ data: [{ role: "admin" }], error: null });
      }
      return stubQuery({ data: [], error: null });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountHook(queryClient);

    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBeNull();
    expect(latest.isAdmin).toBe(true);
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(true);
    expect(latest.can(PERMISSIONS.PAYMENTS_READ)).toBe(true);
    expect(tableCalls("user_roles")).toBe(1);
    expect(tableCalls("role_permissions")).toBe(0);
  });

  it("refetches neither query when nothing failed", async () => {
    from.mockImplementation((table: string) => {
      if (table === "user_roles") {
        return stubQuery({ data: [{ role: "accountant" }], error: null });
      }
      return stubQuery({ data: [{ permission_code: PERMISSIONS.TENANTS_READ }], error: null });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountHook(queryClient);

    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBeNull();
    expect(latest.can(PERMISSIONS.TENANTS_READ)).toBe(true);

    const rolesBeforeRetry = tableCalls("user_roles");
    const permsBeforeRetry = tableCalls("role_permissions");

    await act(async () => {
      await latest.retry();
    });

    expect(tableCalls("user_roles")).toBe(rolesBeforeRetry);
    expect(tableCalls("role_permissions")).toBe(permsBeforeRetry);
  });
});
