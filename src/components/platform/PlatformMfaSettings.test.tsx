/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

import { PlatformMfaSettings } from "./PlatformMfaSettings";

let container: HTMLDivElement;
let root: Root;

const getStatus = vi.fn();
const disableMfa = vi.fn();
const enableMfa = vi.fn();
const challengeAndVerify = vi.fn();
const onNavigateToMfa = vi.fn();

/** يركّب مكوّن إعدادات التحقق بخطوتين داخل حاوية jsdom. */
function mountSettings() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <PlatformMfaSettings
        getStatus={getStatus}
        disableMfa={disableMfa}
        enableMfa={enableMfa}
        challengeAndVerify={challengeAndVerify}
        onNavigateToMfa={onNavigateToMfa}
      />,
    );
  });
}

/** ينتظر انتهاء الوعود المجدولة بعد التفاعل. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

/** يكتب نصاً في حقل إدخال React. */
function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** يضغط زراً داخل الحاوية أو النافذة المفتوحة. */
async function clickButton(text: string) {
  const button = [...document.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(text),
  );
  expect(button, `button ${text}`).toBeDefined();
  await act(async () => {
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
}

/** يقدّم النموذج داخل النافذة المفتوحة. */
async function submitDialogForm() {
  const form = document.querySelector('[role="dialog"] form') as HTMLFormElement | null;
  expect(form).not.toBeNull();
  await act(async () => {
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await settle();
}

/** يختار أحد الخيارات داخل مجموعة أزرار الاختيار في النافذة المفتوحة. */
async function chooseRadio(name: string, value: string) {
  const radio = document.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);
  expect(radio, `radio ${name}=${value}`).not.toBeNull();
  act(() => {
    radio!.click();
  });
  await settle();
}

/**
 * يبني خطأ GoTrue الحقيقي عند رمز TOTP خاطئ.
 *
 * The shape matters: the shared `isInvalidTotpCodeError` helper recognises the
 * machine-readable `mfa_verification_failed` code and the "Invalid TOTP code
 * entered" message only, so a fixture with a vaguer wording would prove
 * nothing about the wrong-code branch.
 */
function wrongTotpCodeError(): Error {
  return Object.assign(new Error("Invalid TOTP code entered"), {
    code: "mfa_verification_failed",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getStatus.mockResolvedValue({ enabled: true, hasVerifiedFactor: true });
  disableMfa.mockResolvedValue({ ok: true });
  enableMfa.mockResolvedValue({ ok: true, enrolRequired: false });
  challengeAndVerify.mockResolvedValue(undefined);
});

afterEach(() => {
  if (root) {
    act(() => root.unmount());
    container.remove();
  }
});

describe("PlatformMfaSettings", () => {
  it("disables MFA while keeping the factor after verifying the 6-digit code", async () => {
    mountSettings();
    await settle();

    expect(container.textContent).toContain("platform.settings.mfa.statusOn");
    await clickButton("platform.settings.mfa.turnOff");

    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "123456");
    await submitDialogForm();

    expect(challengeAndVerify).toHaveBeenCalledWith("123456");
    expect(disableMfa).toHaveBeenCalledWith({ keepFactor: true });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it("disables MFA and deletes the factor when the delete option is selected", async () => {
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOff");

    const deleteRadio = document.querySelector<HTMLInputElement>(
      'input[name="disable-mfa-mode"][value="delete"]',
    )!;
    act(() => {
      deleteRadio.click();
    });

    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "654321");
    await submitDialogForm();

    expect(challengeAndVerify).toHaveBeenCalledWith("654321");
    expect(disableMfa).toHaveBeenCalledWith({ keepFactor: false });
  });

  it("shows a wrong-code error and does not call disableMfa when challengeAndVerify fails", async () => {
    challengeAndVerify.mockRejectedValueOnce(wrongTotpCodeError());
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOff");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "111222");
    await submitDialogForm();

    expect(disableMfa).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.wrongCode",
    );
  });

  it("shows reverify_required error distinctly when disableMfa rejects due to stale amr", async () => {
    disableMfa.mockResolvedValueOnce({ ok: false, reason: "reverify_required" });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOff");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "111222");
    await submitDialogForm();

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.reverifyRequired",
    );
  });

  it("shows warning when MFA is off and restores kept factor after code verification", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: true });
    mountSettings();
    await settle();

    expect(container.textContent).toContain("platform.settings.mfa.offWarning");
    await clickButton("platform.settings.mfa.turnOn");

    const restoreRadio = document.querySelector<HTMLInputElement>(
      'input[name="enable-mfa-mode"][value="restore"]',
    );
    expect(restoreRadio).not.toBeNull();

    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-enable-code")!;
    typeInto(codeInput, "222333");
    await submitDialogForm();

    expect(challengeAndVerify).toHaveBeenCalledWith("222333");
    expect(enableMfa).toHaveBeenCalledWith({ mode: "restore" });
    expect(onNavigateToMfa).not.toHaveBeenCalled();
  });

  it("hides the restore option when no kept factor exists and navigates to /platform/mfa for new", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: false });
    enableMfa.mockResolvedValueOnce({ ok: true, enrolRequired: true });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");

    expect(document.querySelector('input[name="enable-mfa-mode"][value="restore"]')).toBeNull();
    expect(document.querySelector('input[name="enable-mfa-mode"][value="new"]')).not.toBeNull();

    await submitDialogForm();

    expect(challengeAndVerify).not.toHaveBeenCalled();
    expect(enableMfa).toHaveBeenCalledWith({ mode: "new" });
    expect(onNavigateToMfa).toHaveBeenCalledTimes(1);
  });

  it("does not call enableMfa when restore code verification fails", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: true });
    challengeAndVerify.mockRejectedValueOnce(wrongTotpCodeError());
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-enable-code")!;
    typeInto(codeInput, "999888");
    await submitDialogForm();

    expect(enableMfa).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.wrongCode",
    );
  });

  it("asks for the current code before a new code is created while a factor is kept", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: true });
    enableMfa.mockResolvedValueOnce({ ok: true, enrolRequired: true });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    await chooseRadio("enable-mfa-mode", "new");

    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-enable-code");
    expect(codeInput).not.toBeNull();

    typeInto(codeInput!, "444555");
    await submitDialogForm();

    expect(challengeAndVerify).toHaveBeenCalledWith("444555");
    expect(enableMfa).toHaveBeenCalledWith({ mode: "new" });
    expect(onNavigateToMfa).toHaveBeenCalledTimes(1);
  });

  it("shows the no_kept_factor message when the server finds nothing to restore", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: true });
    enableMfa.mockResolvedValueOnce({ ok: false, reason: "no_kept_factor" });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-enable-code")!;
    typeInto(codeInput, "222333");
    await submitDialogForm();

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.noKeptFactor",
    );
    expect(onNavigateToMfa).not.toHaveBeenCalled();
  });

  it("shows an error and stays put when enabling a new code fails", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: false });
    enableMfa.mockResolvedValueOnce({ ok: false, reason: "reverify_required" });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    await submitDialogForm();

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.reverifyRequired",
    );
    expect(onNavigateToMfa).not.toHaveBeenCalled();
  });

  it("shows a generic failure when the server call itself fails", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: false });
    enableMfa.mockRejectedValueOnce(new Error("network down"));
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    await submitDialogForm();

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.generic",
    );
    expect(onNavigateToMfa).not.toHaveBeenCalled();
  });

  it("does not call challengeAndVerify when the disable code is not six digits", async () => {
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOff");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "12345");
    await submitDialogForm();

    expect(challengeAndVerify).not.toHaveBeenCalled();
    expect(disableMfa).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.invalidCode",
    );
  });

  it("does not call challengeAndVerify when the enable code is not six digits", async () => {
    getStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: true });
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOn");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-enable-code")!;
    typeInto(codeInput, "12a456");
    await submitDialogForm();

    expect(challengeAndVerify).not.toHaveBeenCalled();
    expect(enableMfa).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "platform.settings.mfa.error.invalidCode",
    );
  });

  it("shows a generic failure when the challenge fails for a reason other than a wrong code", async () => {
    challengeAndVerify.mockRejectedValueOnce(new Error("NO_VERIFIED_FACTOR"));
    mountSettings();
    await settle();

    await clickButton("platform.settings.mfa.turnOff");
    const codeInput = document.querySelector<HTMLInputElement>("#platform-mfa-disable-code")!;
    typeInto(codeInput, "111222");
    await submitDialogForm();

    expect(disableMfa).not.toHaveBeenCalled();
    const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
    expect(dialogText).toContain("platform.settings.mfa.error.generic");
    expect(dialogText).not.toContain("platform.settings.mfa.error.wrongCode");
  });
});
