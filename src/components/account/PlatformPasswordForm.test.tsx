/**
 * @vitest-environment jsdom
 *
 * نموذج تغيير كلمة مرور مشرف المنصة: تطابق التأكيد، رسائل الأخطاء، والخروج ثم التوجيه عند النجاح.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { signOut: () => mocks.signOut() } },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));

const { PlatformPasswordForm } = await import("@/components/account/PlatformPasswordForm");
type ChangeResult =
  | { ok: true; sessionsRevoked: boolean }
  | { ok: false; reason: "wrong_password" | "rate_limited" };

let container: HTMLDivElement;
let root: Root;
let changePassword: Mock<
  (input: { currentPassword: string; newPassword: string }) => Promise<ChangeResult>
>;

/** يركّب النموذج بدالة تغيير كلمة مرور وهمية. */
async function mount(): Promise<void> {
  await act(async () => {
    root.render(<PlatformPasswordForm changePassword={changePassword} />);
  });
}

/** يضبط قيمة حقل إدخال ويطلق أحداث الإدخال اللازمة لـ react-hook-form. */
async function setInputValue(selector: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`Missing input ${selector}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** يملأ الحقول الثلاثة ويرسل النموذج ثم ينتظر تحديثات React. */
async function submitForm(current: string, next: string, confirm: string): Promise<void> {
  await setInputValue("#platform-current-password", current);
  await setInputValue("#platform-new-password", next);
  await setInputValue("#platform-confirm-password", confirm);

  const form = container.querySelector("form");
  if (!form) throw new Error("Missing form");
  await act(async () => {
    form.requestSubmit();
  });
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  changePassword = vi.fn();
  mocks.signOut.mockReset().mockResolvedValue({ error: null });
  mocks.navigate.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("PlatformPasswordForm", () => {
  it("shows confirmation mismatch error without calling changePassword", async () => {
    await mount();
    await submitForm("old-password-1", "new-password-2", "different-password-3");

    expect(changePassword).not.toHaveBeenCalled();
    expect(container.textContent).toContain("account.platformPassword.error.mismatch");
  });

  it("shows weak password error without calling changePassword", async () => {
    await mount();
    await submitForm("old-password-1", "short", "short");

    expect(changePassword).not.toHaveBeenCalled();
    expect(container.textContent).toContain("account.platformPassword.error.weak");
  });

  it("shows sameAsCurrent error without calling changePassword", async () => {
    await mount();
    await submitForm("same-password-1", "same-password-1", "same-password-1");

    expect(changePassword).not.toHaveBeenCalled();
    expect(container.textContent).toContain("account.platformPassword.error.sameAsCurrent");
  });

  it.each([
    ["wrong_password", "account.platformPassword.error.wrongPassword"],
    ["rate_limited", "account.platformPassword.error.rateLimited"],
  ] as const)("shows distinct error for %s", async (reason, expectedKey) => {
    changePassword.mockResolvedValue({ ok: false, reason });

    await mount();
    await submitForm("old-password-1", "new-password-2", "new-password-2");

    expect(container.textContent).toContain(expectedKey);
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("shows generic error when changePassword rejects", async () => {
    changePassword.mockRejectedValue(new Error("network error"));

    await mount();
    await submitForm("old-password-1", "new-password-2", "new-password-2");

    expect(container.textContent).toContain("account.platformPassword.error.generic");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("signs out and navigates to /platform/login with passwordChanged=1 on ok", async () => {
    changePassword.mockResolvedValue({ ok: true, sessionsRevoked: true });

    await mount();
    await submitForm("old-password-1", "new-password-2", "new-password-2");

    expect(changePassword).toHaveBeenCalledWith({
      currentPassword: "old-password-1",
      newPassword: "new-password-2",
    });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/platform/login",
      search: { passwordChanged: "1" },
    });
    expect(mocks.signOut.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );
  });

  it("passes sessionsRevoked=0 in search when sessions were not revoked", async () => {
    changePassword.mockResolvedValue({ ok: true, sessionsRevoked: false });

    await mount();
    await submitForm("old-password-1", "new-password-2", "new-password-2");

    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/platform/login",
      search: { passwordChanged: "1", sessionsRevoked: "0" },
    });
  });
});
