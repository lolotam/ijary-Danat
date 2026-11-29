/**
 * @vitest-environment jsdom
 *
 * يتحقق من صفحة التسويق الرئيسية للمنصة: الاتجاه العربي RTL، وكتل الميزات
 * الثلاث، ومدخل دخول الشركة الذي ينقل إلى `<slug>.<root>/auth` بدل رابط `/auth`
 * الذي ترفضه مضيفات المنصة (T196).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

const openCompanySignIn = vi.hoisted(() => vi.fn());

vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/company/companySignInUrl", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openCompanySignIn,
}));

import { MarketingPage } from "./MarketingPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  openCompanySignIn.mockReset();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider>
        <MarketingPage rootHost="ijary.app" />
      </I18nProvider>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** يكتب عنوان الشركة في مدخل الدخول ويرسل النموذج. */
async function submitAddress(value: string): Promise<void> {
  const input = container.querySelector("#marketing-sign-in-address") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("MarketingPage", () => {
  it("renders in Arabic RTL with the three feature blocks and no link to /auth", () => {
    expect(container.firstElementChild?.getAttribute("dir")).toBe("rtl");
    expect(container.querySelectorAll("article")).toHaveLength(3);
    expect(container.querySelector('a[href="/auth"]')).toBeNull();
    expect(container.querySelector('a[href="#marketing-sign-in"]')).not.toBeNull();
  });

  it("sends a valid company address to that company's sign-in page", async () => {
    await submitAddress("Acme");

    expect(openCompanySignIn).toHaveBeenCalledWith(
      `${window.location.protocol}//acme.ijary.app${
        window.location.port ? `:${window.location.port}` : ""
      }/auth`,
    );
  });

  it("refuses a malformed address without navigating", async () => {
    await submitAddress("acme.example.com");

    expect(openCompanySignIn).not.toHaveBeenCalled();
    expect(container.textContent).toContain(dictionaries.ar["marketing.companyAddressInvalid"]);
  });
});
