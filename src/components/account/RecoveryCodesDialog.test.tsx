/**
 * @vitest-environment jsdom
 *
 * نافذة الرموز وحيدة العرض: النسخ والتنزيل وتأكيد الحفظ.
 *
 * Clipboard, object URLs and anchor clicks are browser boundaries; the dialog
 * and the wording it shows are the real modules. A missing copy path must show
 * the download hint instead of silently pretending the codes were saved.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

const { RecoveryCodesDialog } = await import("@/components/account/RecoveryCodesDialog");

const CODES = Array.from({ length: 10 }, (_, index) => `ABCD234${index}`);

const browser = vi.hoisted(() => ({
  writeText: vi.fn<(text: string) => Promise<void>>(),
  createObjectURL: vi.fn<(blob: Blob) => string>(),
  revokeObjectURL: vi.fn<(url: string) => void>(),
  anchorClick: vi.fn<() => void>(),
}));

let container: HTMLDivElement;
let root: Root;
let onSaved: Mock<() => void>;

/** يركّب النافذة بمجموعة رموز ثابتة. */
async function mount(): Promise<void> {
  await act(async () => {
    root.render(<RecoveryCodesDialog codes={CODES} onSaved={onSaved} />);
  });
}

/** يضغط زراً داخل النافذة المنشأة عبر portal. */
async function click(label: string): Promise<void> {
  const dialog = document.querySelector('[role="dialog"]');
  const button = [...(dialog?.querySelectorAll("button") ?? [])].find((node) =>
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
  onSaved = vi.fn<() => void>();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: browser.writeText },
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: browser.createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: browser.revokeObjectURL,
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(browser.anchorClick);
  browser.writeText.mockReset().mockResolvedValue(undefined);
  browser.createObjectURL.mockReset().mockReturnValue("blob:recovery");
  browser.revokeObjectURL.mockReset();
  browser.anchorClick.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("RecoveryCodesDialog", () => {
  it("shows all ten codes with the one-time warning", async () => {
    await mount();
    const text = document.querySelector('[role="dialog"]')?.textContent;
    expect(text).toContain("account.recoveryCodes.warning");
    for (const code of CODES) expect(text).toContain(code);
  });

  it("copies every code as one line per code", async () => {
    await mount();
    await click("account.recoveryCodes.copy");

    expect(browser.writeText).toHaveBeenCalledWith(CODES.join("\n"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "account.recoveryCodes.copied",
    );
  });

  it("downloads the plain codes as a text file", async () => {
    await mount();
    await click("account.recoveryCodes.download");

    const blob = browser.createObjectURL.mock.calls[0][0] as Blob;
    expect(await blob.text()).toContain(CODES[0]);
    expect(browser.anchorClick).toHaveBeenCalledTimes(1);
  });

  it("shows the download hint when the clipboard refuses the copy", async () => {
    browser.writeText.mockRejectedValueOnce(new Error("denied"));
    await mount();
    await click("account.recoveryCodes.copy");

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "account.recoveryCodes.copyFailed",
    );
  });

  it("reports the confirmation to the caller so it can clear the codes", async () => {
    await mount();
    await click("account.recoveryCodes.saved");

    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("keeps the codes when Escape is pressed", async () => {
    await mount();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("shows no close button, so the codes cannot be dismissed away", async () => {
    await mount();

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector("[aria-label='common.close']")).toBeNull();
  });
});
