/**
 * @vitest-environment jsdom
 *
 * يتحقق من أن صفحة دخول جلسة الدعم تفتح الجلسة حتى لو شُغّل أثرها مرتين.
 *
 * Regression for the quickstart Phase 5 local check (2026-11-28): under
 * StrictMode the page's effect ran twice. The first run read the token and
 * cleared the fragment, the second found no token and showed "no token", and
 * the first run's answer was discarded by its cleanup — so every support link
 * failed in development.
 */
import { act, StrictMode, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navigate = vi.fn();
const acceptSupportSessionToken = vi.fn();
const setSession = vi.fn();

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => navigate,
}));
vi.mock("@/platform/supportSessionFns", () => ({
  acceptSupportSessionToken: (input: unknown) => acceptSupportSessionToken(input),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { setSession: (input: unknown) => setSession(input) } },
}));

const Page = (
  (await import("@/routes/support-session")).Route as unknown as {
    options: { component: () => ReactElement };
  }
).options.component;

let container: HTMLDivElement;
let root: Root;

/** يرسم الصفحة داخل StrictMode وينتظر انتهاء محاولة فتح الجلسة. */
async function renderPage(): Promise<void> {
  await act(async () => {
    root.render(
      <StrictMode>
        <I18nProvider>
          <Page />
        </I18nProvider>
      </StrictMode>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

beforeEach(() => {
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  navigate.mockReset();
  acceptSupportSessionToken.mockReset().mockResolvedValue({ accepted: true });
  setSession.mockReset().mockResolvedValue({ error: null });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("support session page", () => {
  it("opens the panel once from a valid link even when its effect runs twice", async () => {
    window.history.replaceState(null, "", "/support-session#token=support-token");

    await renderPage();

    expect(acceptSupportSessionToken).toHaveBeenCalledTimes(1);
    expect(acceptSupportSessionToken).toHaveBeenCalledWith({ token: "support-token" });
    expect(navigate).toHaveBeenCalledWith({ to: "/admin" });
    expect(container.textContent).not.toContain(dictionaries.en["supportSession.route.noToken"]);
    expect(window.location.hash).toBe("");
  });

  it("says the link has no token when the fragment is empty", async () => {
    window.history.replaceState(null, "", "/support-session");

    await renderPage();

    expect(acceptSupportSessionToken).not.toHaveBeenCalled();
    expect(container.textContent).toContain(dictionaries.en["supportSession.route.noToken"]);
  });
});
