/**
 * @vitest-environment jsdom
 *
 * نموذج رمز الاستعادة: ضبط الشكل، تفريق أخطاء الخادم، وتحديث الجلسة قبل الإبلاغ.
 *
 * The redeem callback stands in for the server function; GoTrue's session
 * refresh is faked at the Supabase boundary. The form, its parser and its
 * notices are the real code under test.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ refreshSession: vi.fn() }));

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { refreshSession: () => api.refreshSession() } },
}));

const { RecoveryCodeForm } = await import("@/components/auth/RecoveryCodeForm");

type RedeemOutcome = { ok: true } | { ok: false; reason: "invalid" | "rate_limited" };

let container: HTMLDivElement;
let root: Root;
let redeem: Mock<(code: string) => Promise<RedeemOutcome>>;
let onVerified: Mock<() => void>;

/** يركّب النموذج بنتيجة الاستعادة المُعدّة للاختبار. */
async function mount(): Promise<void> {
  await act(async () => {
    root.render(
      <RecoveryCodeForm inputId="recovery-code" onRedeem={redeem} onVerified={onVerified} />,
    );
  });
}

/** يكتب الرمز ويرسل النموذج ثم ينتظر تحديثات React. */
async function submit(raw: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>("#recovery-code");
  if (!input) throw new Error("No recovery input");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, raw);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.form!.requestSubmit();
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** يضغط زراً داخل النموذج بمفتاح الترجمة المعطى. */
async function click(label: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(label),
  );
  if (!button) throw new Error(`No button labelled ${label}`);
  await act(async () => {
    button.click();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  redeem = vi.fn<(code: string) => Promise<RedeemOutcome>>();
  onVerified = vi.fn<() => void>();
  api.refreshSession.mockReset().mockResolvedValue({ data: {}, error: null });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("RecoveryCodeForm", () => {
  it.each([
    ["invalid", "mfa.recovery.error.invalid"],
    ["rate_limited", "mfa.recovery.error.rateLimited"],
  ] as const)(
    "shows a distinct error for %s without refreshing the session",
    async (reason, key) => {
      redeem.mockResolvedValue({ ok: false, reason });

      await mount();
      await submit("ABCD-2345");

      expect(container.textContent).toContain(key);
      expect(api.refreshSession).not.toHaveBeenCalled();
      expect(onVerified).not.toHaveBeenCalled();
    },
  );

  it("asks for a reload when the code worked but the session refresh failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    redeem.mockResolvedValue({ ok: true });
    api.refreshSession.mockRejectedValueOnce(new Error("network down"));

    await mount();
    await submit("ABCD-2345");

    expect(container.textContent).toContain("mfa.recovery.refreshFailed");
    expect(container.textContent).not.toContain("mfa.recovery.error.invalid");
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("asks for a reload when the session refresh answers with an error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    redeem.mockResolvedValue({ ok: true });
    // GoTrue reports a failed refresh in the result instead of rejecting.
    api.refreshSession.mockResolvedValueOnce({
      data: { session: null, user: null },
      error: new Error("refresh token is gone"),
    });

    await mount();
    await submit("ABCD-2345");

    expect(container.textContent).toContain("mfa.recovery.refreshFailed");
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("normalises the pasted code, refreshes, then reports success", async () => {
    redeem.mockResolvedValue({ ok: true });

    await mount();
    await submit("ab cd-2345");

    expect(redeem).toHaveBeenCalledWith("ABCD2345");
    expect(api.refreshSession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("mfa.recovery.removed");
  });

  it("keeps the removal notice on screen until the user continues", async () => {
    redeem.mockResolvedValue({ ok: true });

    await mount();
    await submit("ABCD-2345");

    // The caller unmounts the screen, so the notice is only readable while
    // the hand-over waits for the button.
    expect(onVerified).not.toHaveBeenCalled();
    expect(container.textContent).toContain("mfa.recovery.removed");

    await click("mfa.recovery.continue");

    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(api.refreshSession.mock.invocationCallOrder[0]).toBeLessThan(
      onVerified.mock.invocationCallOrder[0],
    );
  });

  it("rejects a short code locally before calling the server", async () => {
    await mount();
    await submit("ABCD23");

    expect(container.textContent).toContain("mfa.recovery.error.code");
    expect(redeem).not.toHaveBeenCalled();
  });
});
