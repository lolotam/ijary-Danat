/**
 * @vitest-environment jsdom
 *
 * يتحقق من أن دخول حساب شركة أخرى على صفحتي الدخول يبدو تماماً كخطأ كلمة المرور.
 *
 * Regression for the T090 local check (2026-11-28): signing in at beta's
 * address with alpha's account email showed a blank, reset form, while a wrong
 * password showed "invalid credentials" — so the form told a visitor which
 * accounts exist on another company. GoTrue's session lands before the
 * host-company check finishes; the page acted on it, routed the account into
 * the panel for a moment, and the trip back remounted the page and dropped the
 * message. The auth context here replays that order: session first, then the
 * check signs it out and answers "Invalid login credentials".
 */
import { act, type ReactElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_BRANDING } from "@/fns/publicBranding";
import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navigate = vi.fn();
let user: { id: string } | null = null;
const listeners = new Set<() => void>();

/** يغيّر المستخدم الحالي ويُبلغ كل من يقرأ سياق الدخول الوهمي. */
function setUser(next: { id: string } | null): void {
  user = next;
  listeners.forEach((notify) => notify());
}

/** يعيد المستخدم الحالي من مخزن الدخول الوهمي بطريقة يتابعها React. */
function useFakeUser(): { id: string } | null {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => user,
  );
}

vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: unknown) => ({
    options,
    useLoaderData: () => ({ branding: PLATFORM_BRANDING }),
    useSearch: () => ({}),
  }),
  Link: ({ children }: { children: unknown }) => children,
  useNavigate: () => navigate,
}));
vi.mock("@/hooks/usePortalData", () => ({
  // Another company's staff account reads as staff and as a renter, so either
  // page would route it onward if it acted before the company check.
  usePortalIdentity: () => ({
    data: useFakeUser() ? { isStaff: true, isTenant: true } : undefined,
    isError: false,
  }),
}));
vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => ({
    user: useFakeUser(),
    loading: false,
    signOut: async () => setUser(null),
    signInWithPassword: async (identifier: string) => {
      if (identifier !== "other.company@auth.ijary.invalid") {
        return { error: "Invalid login credentials" };
      }
      setUser({ id: "user-of-another-company" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      setUser(null);
      return { error: "Invalid login credentials" };
    },
  }),
}));

const invalid = dictionaries.en["auth.error.invalid"];
const pages = {
  staff: (await import("@/routes/auth")).Route,
  portal: (await import("@/routes/portal_.auth")).Route,
} as unknown as Record<string, { options: { component: () => ReactElement } }>;

let container: HTMLDivElement;
let root: Root;

/** يكتب في حقل متحكَّم به بالطريقة التي يلتقطها React. */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** يرسم صفحة الدخول ويرسل المعرّف وكلمة المرور، ثم ينتظر انتهاء المحاولة. */
async function submit(page: string, identifier: string): Promise<void> {
  const Page = pages[page].options.component;
  act(() => {
    root.render(
      <I18nProvider>
        <Page />
      </I18nProvider>,
    );
  });
  typeInto(container.querySelector<HTMLInputElement>("#identifier")!, identifier);
  typeInto(container.querySelector<HTMLInputElement>("#password")!, "Ijary-Local-2026!");
  await act(async () => {
    container.querySelector("form")!.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

beforeEach(() => {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  navigate.mockReset();
  user = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe.each(["staff", "portal"])("%s sign-in page", (page) => {
  it("answers another company's account exactly like a wrong password", async () => {
    await submit(page, "other.company@auth.ijary.invalid");
    const crossCompany = container.querySelector("form")!.textContent;

    expect(navigate).not.toHaveBeenCalled();
    expect(crossCompany).toContain(invalid);

    act(() => root.unmount());
    root = createRoot(container);
    await submit(page, "admin");
    expect(container.querySelector("form")!.textContent).toBe(crossCompany);
  });
});
