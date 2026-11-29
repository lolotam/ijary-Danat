/**
 * @vitest-environment jsdom
 *
 * بوابة لوحة المشرف العام: قرار الدخول وحالة الوصول.
 *
 * Supabase and the router are system boundaries; the gate decision and the
 * sign-in flow are the real modules. Nothing internal is mocked, so a wrong
 * navigation target fails here.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no media-query API; the real theme provider asks for it on mount.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const state = vi.hoisted(() => ({
  auth: {
    user: null as { id: string } | null,
    loading: false,
    signOut: vi.fn(async () => undefined),
  },
  navigate: vi.fn(),
  pathname: "/platform",
  aal: { currentLevel: "aal1", nextLevel: "aal1" } as {
    currentLevel: string | null;
    nextLevel: string | null;
  },
  signIn: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (options: Record<string, unknown>) => ({
      ...options,
      useSearch: () => ({}),
    }),
    Outlet: () => <div data-testid="outlet" />,
    Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
    useNavigate: () => state.navigate,
    useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
      select({ location: { pathname: state.pathname } }),
  };
});

vi.mock("@/auth/AuthProvider", () => ({ useAuth: () => state.auth }));

vi.mock("@/i18n/provider", () => {
  const value = {
    t: (key: string) => key,
    dir: "rtl",
    locale: "ar",
    toggle: vi.fn(),
    setLocale: vi.fn(),
  };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      signInWithPassword: (args: unknown) => state.signIn(args),
      signOut: () => state.auth.signOut(),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({ data: state.aal, error: null }),
      },
    },
    rpc: async (name: string, args: unknown) => ({
      data: await state.rpc(name, args),
      error: null,
    }),
  },
}));

const { ThemeProvider } = await import("@/components/ThemeProvider");
const { resolvePlatformAccess } = await import("@/routes/platform");
const { PlatformLoginPage } = await import("@/routes/platform.login");

let container: HTMLDivElement;
let root: Root;

/** يركّب مكوّناً داخل حاوية jsdom نظيفة. */
function mount(ui: ReactNode): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<ThemeProvider>{ui}</ThemeProvider>));
}

/** ينتظر انتهاء الوعود التي أطلقها المكوّن بعد التركيب أو التفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  });
}

/** يكتب قيمة في حقل React بالطريقة التي يلتقطها authoritative change event. */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** يقدّم النموذج ويانتظر معالج الإرسال. */
async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  state.auth.user = null;
  state.auth.loading = false;
  state.auth.signOut.mockReset();
  state.auth.signOut.mockResolvedValue(undefined);
  state.navigate.mockReset();
  state.pathname = "/platform";
  state.aal = { currentLevel: "aal1", nextLevel: "aal1" };
  state.signIn.mockReset();
  state.rpc.mockReset();
  state.rpc.mockResolvedValue(true);
});

afterEach(() => {
  if (root) {
    act(() => root.unmount());
    container.remove();
  }
});

describe("platform gate decision", () => {
  it.each([
    {
      scenario: "the session is still loading",
      input: { loading: true, hasUser: false, aal2: false, isAdmin: false },
      expected: "loading",
    },
    {
      scenario: "there is no signed-in user",
      input: { loading: false, hasUser: false, aal2: false, isAdmin: false },
      expected: "login",
    },
    {
      scenario: "an admin reached aal2",
      input: { loading: false, hasUser: true, aal2: true, isAdmin: true },
      expected: "ready",
    },
    {
      scenario: "an admin or staff account signed in with only a password",
      input: { loading: false, hasUser: true, aal2: false, isAdmin: false },
      expected: "mfa",
    },
    {
      scenario: "an admin signed in with only a password while MFA is disabled",
      input: { loading: false, hasUser: true, aal2: false, isAdmin: true },
      expected: "ready",
    },
    {
      scenario: "a staff account even has a second factor",
      input: { loading: false, hasUser: true, aal2: true, isAdmin: false },
      expected: "denied",
    },
  ])("$scenario -> $expected", ({ input, expected }) => {
    expect(resolvePlatformAccess(input)).toBe(expected);
  });
});

describe("platform sign-in", () => {
  it("sends a one-factor admin to second-factor setup when MFA is enabled", async () => {
    state.signIn.mockResolvedValue({ data: { session: {} }, error: null });
    state.rpc.mockResolvedValueOnce(false);
    mount(<PlatformLoginPage />);
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-email")!,
      "admin@ijary.app",
    );
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-password")!,
      "long-password",
    );

    await submit(container.querySelector("form")!);
    await settle();

    expect(state.signIn).toHaveBeenCalledWith({
      email: "admin@ijary.app",
      password: "long-password",
    });
    expect(state.rpc).toHaveBeenCalledWith("is_platform_admin", undefined);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform/mfa" });
    expect(state.auth.signOut).not.toHaveBeenCalled();
  });

  it("sends an aal1 admin with MFA disabled straight to the panel even with a kept factor", async () => {
    state.aal = { currentLevel: "aal1", nextLevel: "aal2" };
    state.signIn.mockResolvedValue({ data: { session: {} }, error: null });
    state.rpc.mockResolvedValueOnce(true);
    mount(<PlatformLoginPage />);
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-email")!,
      "admin@ijary.app",
    );
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-password")!,
      "long-password",
    );

    await submit(container.querySelector("form")!);
    await settle();

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
    expect(state.navigate).not.toHaveBeenCalledWith({ to: "/platform/mfa" });
  });

  it("sends an admin who already has aal2 straight to the panel", async () => {
    state.aal = { currentLevel: "aal2", nextLevel: "aal2" };
    state.signIn.mockResolvedValue({ data: { session: {} }, error: null });
    mount(<PlatformLoginPage />);
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-email")!,
      "admin@ijary.app",
    );
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-password")!,
      "long-password",
    );

    await submit(container.querySelector("form")!);
    await settle();

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
  });

  it("shows one generic refusal for invalid credentials", async () => {
    state.signIn.mockResolvedValue({
      data: { session: null },
      error: { message: "invalid login credentials" },
    });
    mount(<PlatformLoginPage />);
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-email")!,
      "admin@ijary.app",
    );
    typeInto(
      container.querySelector<HTMLInputElement>("#platform-login-password")!,
      "wrong-password",
    );

    await submit(container.querySelector("form")!);
    await settle();

    expect(container.textContent).toContain("platform.login.error.invalid");
    expect(state.navigate).not.toHaveBeenCalled();
  });
});
