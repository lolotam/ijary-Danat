/**
 * @vitest-environment jsdom
 *
 * شاشة استعادة كلمة المرور برمز: الخطوات الثلاث، ورسائل الأخطاء المترجمة، وزر البدء من جديد.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

const { ForgotPasswordFlow } = await import("@/components/auth/ForgotPasswordFlow");
type Api = import("@/components/auth/ForgotPasswordFlow").ForgotPasswordApi;

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";

let container: HTMLDivElement;
let root: Root;
let api: {
  start: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  confirm: ReturnType<typeof vi.fn>;
};

/**
 * يركّب الشاشة بنوع المعرّف المعطى.
 */
async function mount(identifierKind: "any" | "email" = "any"): Promise<void> {
  await act(async () => {
    root.render(
      <ForgotPasswordFlow
        api={api as unknown as Api}
        identifierKind={identifierKind}
        renderSignInLink={(label) => <a href="/auth">{label}</a>}
      />,
    );
  });
}

/**
 * يضبط قيمة حقل إدخال كما يكتبها المستخدم.
 */
async function type(selector: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`Missing input ${selector}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/**
 * يرسل النموذج الظاهر وينتظر استقرار الحالة.
 */
async function submit(): Promise<void> {
  const form = container.querySelector("form");
  if (!form) throw new Error("Missing form");
  await act(async () => {
    form.requestSubmit();
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/**
 * يضغط الزر الذي يحمل النص المعطى.
 */
async function click(label: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => {
    button.click();
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/**
 * يمرّ بالخطوتين الأوليين حتى شاشة إدخال الرمز.
 */
async function reachVerifyStep(): Promise<void> {
  await mount();
  await type("#forgot-identifier", "owner");
  await submit();
  await submit();
}

/**
 * يعيد نص التنبيه الظاهر، أو null.
 */
function alertText(): string | null {
  return container.querySelector('[role="alert"]')?.textContent ?? null;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  api = {
    start: vi.fn().mockResolvedValue({
      ok: true,
      requestId: REQUEST_ID,
      channels: [{ channel: "email", masked: "o***@danat.com" }],
    }),
    send: vi.fn().mockResolvedValue({ ok: true }),
    confirm: vi.fn().mockResolvedValue({ ok: true }),
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ForgotPasswordFlow", () => {
  it("walks identify, channel and verify, then offers the sign-in link", async () => {
    await reachVerifyStep();
    await type("#forgot-code", "042913");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "N3w-passw0rd");
    await submit();

    expect(api.start).toHaveBeenCalledWith("owner");
    expect(api.send).toHaveBeenCalledWith(REQUEST_ID, "email");
    expect(api.confirm).toHaveBeenCalledWith(REQUEST_ID, "042913", "N3w-passw0rd");
    expect(container.textContent).toContain("forgotPassword.done");
    expect(container.querySelector('a[href="/auth"]')?.textContent).toBe("forgotPassword.signIn");
  });

  it("shows the masked destinations left to right", async () => {
    await mount();
    await type("#forgot-identifier", "owner");
    await submit();

    const mask = [...container.querySelectorAll('[dir="ltr"]')].find(
      (node) => node.textContent === "o***@danat.com",
    );
    expect(mask).toBeTruthy();
  });

  it("shows the generic registered label when the server sends no mask", async () => {
    api.start.mockResolvedValue({
      ok: true,
      requestId: REQUEST_ID,
      channels: [
        { channel: "email", masked: null },
        { channel: "whatsapp", masked: null },
      ],
    });
    await mount();
    await type("#forgot-identifier", "owner");
    await submit();

    expect(container.textContent).toContain("forgotPassword.channel.registered.email");
    expect(container.textContent).toContain("forgotPassword.channel.registered.whatsapp");
  });

  it("accepts a code typed in Arabic-Indic digits and sends it as ASCII", async () => {
    await reachVerifyStep();
    await type("#forgot-code", "٠٤٢٩١٣");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "N3w-passw0rd");
    await submit();

    expect(api.confirm).toHaveBeenCalledWith(REQUEST_ID, "042913", "N3w-passw0rd");
  });

  it("keeps start over disabled while a send is still in flight", async () => {
    let finishSend: (value: { ok: true }) => void = () => {};
    api.send.mockReturnValue(new Promise((resolve) => (finishSend = resolve)));
    await mount();
    await type("#forgot-identifier", "owner");
    await submit();
    await submit();

    const startOver = () =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent === "forgotPassword.startOver",
      );
    expect(startOver()?.disabled).toBe(true);

    await act(async () => finishSend({ ok: true }));
    expect(container.querySelector("#forgot-code")).not.toBeNull();
  });

  it("asks for an email on the platform page", async () => {
    await mount("email");

    expect(container.querySelector("#forgot-identifier")?.getAttribute("type")).toBe("email");
    expect(container.textContent).toContain("forgotPassword.identify.email");
  });

  it("checks the code format before calling the server", async () => {
    await reachVerifyStep();
    await type("#forgot-code", "12a4");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "N3w-passw0rd");
    await submit();

    expect(alertText()).toBe("forgotPassword.verify.codeFormat");
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it("checks that the two passwords match before calling the server", async () => {
    await reachVerifyStep();
    await type("#forgot-code", "042913");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "different-1");
    await submit();

    expect(alertText()).toBe("passwordReset.mismatch");
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it("offers to start over after an invalid code, keeping the identifier", async () => {
    api.confirm.mockResolvedValue({ ok: false, error: "RESET_CODE_INVALID" });
    await reachVerifyStep();
    await type("#forgot-code", "000000");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "N3w-passw0rd");
    await submit();

    expect(alertText()).toBe("forgotPassword.error.codeInvalid");
    await click("forgotPassword.startOver");
    expect(container.querySelector<HTMLInputElement>("#forgot-identifier")?.value).toBe("owner");
  });

  it("tells a held account to try again in a few minutes", async () => {
    api.confirm.mockResolvedValue({ ok: false, error: "RESET_HELD" });
    await reachVerifyStep();
    await type("#forgot-code", "042913");
    await type("#forgot-new-password", "N3w-passw0rd");
    await type("#forgot-confirm-password", "N3w-passw0rd");
    await submit();

    expect(alertText()).toBe("forgotPassword.error.held");
    expect(container.textContent).not.toContain("forgotPassword.startOver");
  });

  it("shows the rate-limit message on the first step", async () => {
    api.start.mockResolvedValue({ ok: false, error: "RESET_RATE_LIMITED" });
    await mount();
    await type("#forgot-identifier", "owner");
    await submit();

    expect(alertText()).toBe("forgotPassword.error.rateLimited");
  });

  it("turns a network failure into the generic failure message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api.start.mockRejectedValue(new Error("offline"));
    await mount();
    await type("#forgot-identifier", "owner");
    await submit();

    expect(alertText()).toBe("forgotPassword.error.failed");
  });

  it("resends on the same channel and confirms with a notice", async () => {
    await reachVerifyStep();
    await click("forgotPassword.verify.resend");

    expect(api.send).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "forgotPassword.verify.resent",
    );
  });
});
