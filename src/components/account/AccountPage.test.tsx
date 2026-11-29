/**
 * @vitest-environment jsdom
 *
 * صفحة حسابي: عرض رابط تغيير كلمة المرور أو قسم كلمة المرور المخصّص حسب `passwordChangeNext`.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    children,
  }: {
    to: string;
    search?: Record<string, unknown>;
    children: ReactNode;
  }) => (
    <a href={to} data-search={JSON.stringify(search)}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/account/TwoFactorSettings", () => ({
  TwoFactorSettings: () => <div data-testid="two-factor-settings" />,
}));

const { AccountPage } = await import("@/components/account/AccountPage");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("AccountPage", () => {
  it("renders the reset-password link and ignores passwordSection when passwordChangeNext is set", async () => {
    await act(async () => {
      root.render(
        <AccountPage
          name="Admin User"
          email="admin@ijary.app"
          roleLabel="Admin"
          passwordChangeNext="/admin"
          twoFactorMandatory={false}
          regenerateRecoveryCodes={vi.fn()}
          passwordSection={<div data-testid="custom-password-section">custom</div>}
        />,
      );
    });

    const link = container.querySelector('a[href="/reset-password"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("data-search")).toBe(
      JSON.stringify({ change: "self", next: "/admin" }),
    );
    expect(container.querySelector('[data-testid="custom-password-section"]')).toBeNull();
  });

  it("renders passwordSection when passwordChangeNext is null", async () => {
    await act(async () => {
      root.render(
        <AccountPage
          name="Super Admin"
          email="super@ijary.app"
          roleLabel="Super Admin"
          passwordChangeNext={null}
          twoFactorMandatory={true}
          regenerateRecoveryCodes={vi.fn()}
          passwordSection={<div data-testid="custom-password-section">custom</div>}
        />,
      );
    });

    expect(container.querySelector('a[href="/reset-password"]')).toBeNull();
    expect(container.querySelector('[data-testid="custom-password-section"]')).not.toBeNull();
  });
});
