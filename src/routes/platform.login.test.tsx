/**
 * @vitest-environment jsdom
 *
 * صفحة دخول المشرف العام: عرض إشعار تغيير كلمة المرور وتحذير بقاء الجلسات عند الحاجة.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  search: {} as { passwordChanged?: "1"; sessionsRevoked?: "0" },
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => mocks.search,
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      signInWithPassword: vi.fn(),
      mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
    },
  },
}));

vi.mock("@/components/BrandLogo", () => ({
  BrandLogo: () => <div data-testid="brand-logo" />,
}));

vi.mock("@/components/ThemeToggle", () => ({
  ThemeToggle: () => <div data-testid="theme-toggle" />,
}));

const { PlatformLoginPage, Route } = await import("./platform.login");

let container: HTMLDivElement;
let root: Root;

/** يركّب صفحة دخول المشرف العام مع معاملات البحث الحالية. */
async function mount(): Promise<void> {
  await act(async () => {
    root.render(<PlatformLoginPage />);
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.search = {};
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PlatformLoginPage", () => {
  it("hides the password-changed notice when passwordChanged is absent", async () => {
    await mount();
    expect(container.textContent).not.toContain("account.platformPassword.changed");
    expect(container.textContent).not.toContain("account.platformPassword.sessionsNotRevoked");
  });

  it("shows the password-changed notice when passwordChanged=1", async () => {
    mocks.search = { passwordChanged: "1" };
    await mount();
    expect(container.textContent).toContain("account.platformPassword.changed");
    expect(container.textContent).not.toContain("account.platformPassword.sessionsNotRevoked");
  });

  it("shows the sessions-not-revoked warning when sessionsRevoked=0", async () => {
    mocks.search = { passwordChanged: "1", sessionsRevoked: "0" };
    await mount();
    expect(container.textContent).toContain("account.platformPassword.changed");
    expect(container.textContent).toContain("account.platformPassword.sessionsNotRevoked");
  });

  it("validates search params cleanly", () => {
    const validate = (
      Route as unknown as { validateSearch: (s: Record<string, unknown>) => unknown }
    ).validateSearch;
    expect(validate({ passwordChanged: "1", sessionsRevoked: "0" })).toEqual({
      passwordChanged: "1",
      sessionsRevoked: "0",
    });
    expect(validate({ passwordChanged: "other", sessionsRevoked: "1" })).toEqual({
      passwordChanged: undefined,
      sessionsRevoked: undefined,
    });
  });
});
