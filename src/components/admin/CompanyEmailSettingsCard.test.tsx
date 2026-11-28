/**
 * @vitest-environment jsdom
 *
 * يختبر بطاقة إعدادات البريد للشركة: الخيارات الثلاثة، عدم تعبئة الأسرار،
 * تعطيل خيار المنصة عند عدم التوفّر، وإسقاط الأسرار الفارغة عند الحفظ.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EmailSenderStatus } from "@/fns/emailSenderStatus";
import { dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

const mocks = vi.hoisted(() => ({
  saveCompanyEmailSettings: vi.fn(),
  sendCompanyTestEmail: vi.fn(),
}));

vi.mock("@/fns/companyEmailSettings", () => ({
  saveCompanyEmailSettings: mocks.saveCompanyEmailSettings,
  sendCompanyTestEmail: mocks.sendCompanyTestEmail,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// Radix RadioGroup measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CompanyEmailSettingsCard } = await import("./CompanyEmailSettingsCard");

let container: HTMLDivElement;
let root: Root;

/** يرسم البطاقة بالحالة المعطاة داخل مزوّد الترجمة العربية. */
function mount(status: EmailSenderStatus, onSaved?: () => void): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider>
        <CompanyEmailSettingsCard
          failed={false}
          loading={false}
          status={status}
          onSaved={onSaved}
        />
      </I18nProvider>,
    );
  });
}

/** ينتظر استقرار التأثيرات والوعود بعد التفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** يغيّر قيمة حقل إدخال في DOM مع إطلاق حدث React المناسب. */
function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("CompanyEmailSettingsCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saveCompanyEmailSettings.mockResolvedValue({ option: "resend", secretsVersion: 2 });
    mocks.sendCompanyTestEmail.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("renders all three email options", async () => {
    mount({
      option: "platform",
      mode: "platform",
      from: '"Danat" <noreply@ijary.app>',
      replyTo: "info@danat.kw",
      configured: true,
      platformAvailable: true,
      last4: {},
    });
    await settle();

    expect(container.querySelector("#email-option-platform")).not.toBeNull();
    expect(container.querySelector("#email-option-resend")).not.toBeNull();
    expect(container.querySelector("#email-option-smtp")).not.toBeNull();
    expect(container.textContent).toContain(dictionaries.ar["emailSender.option.platform"]);
    expect(container.textContent).toContain(dictionaries.ar["emailSender.option.resend"]);
    expect(container.textContent).toContain(dictionaries.ar["emailSender.option.smtp"]);
  });

  it("disables the platform option with an explanation when platform_unavailable", async () => {
    mount({
      option: "platform",
      mode: "none",
      reason: "platform_unavailable",
      from: null,
      replyTo: "info@danat.kw",
      configured: false,
      platformAvailable: false,
      last4: {},
    });
    await settle();

    const platformRadio = container.querySelector("#email-option-platform") as HTMLButtonElement;
    expect(platformRadio.disabled).toBe(true);
    expect(container.textContent).toContain(
      dictionaries.ar["emailSender.option.platformUnavailable"],
    );
  });

  it("never prefills secrets, shows last4 placeholders, displays webhook URL, and omits blank secrets on save", async () => {
    const onSaved = vi.fn();
    mount(
      {
        option: "resend",
        mode: "own",
        from: "billing@company.kw",
        replyTo: "info@company.kw",
        configured: true,
        platformAvailable: true,
        last4: { apiKey: "9876", webhookSecret: "4321" },
        webhookPath: "/api/public/webhooks/resend/company-1",
      },
      onSaved,
    );
    await settle();

    const apiKeyInput = container.querySelector("#email-resend-api-key") as HTMLInputElement;
    const webhookSecretInput = container.querySelector(
      "#email-resend-webhook-secret",
    ) as HTMLInputElement;
    const webhookUrlInput = container.querySelector(
      "#email-resend-webhook-url",
    ) as HTMLInputElement;

    expect(apiKeyInput.type).toBe("password");
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.placeholder).toBe("•••• 9876");

    expect(webhookSecretInput.type).toBe("password");
    expect(webhookSecretInput.value).toBe("");
    expect(webhookSecretInput.placeholder).toBe("•••• 4321");

    expect(webhookUrlInput.value).toBe(
      `${window.location.origin}/api/public/webhooks/resend/company-1`,
    );

    const saveButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(dictionaries.ar["emailSender.saveButton"]),
    );
    expect(saveButton).toBeDefined();

    await act(async () => {
      saveButton!.click();
    });
    await settle();

    expect(mocks.saveCompanyEmailSettings).toHaveBeenCalledTimes(1);
    const payload = mocks.saveCompanyEmailSettings.mock.calls[0][0].data;
    expect(payload).toEqual({
      option: "resend",
      fromEmail: "billing@company.kw",
    });
    expect("apiKey" in payload).toBe(false);
    expect("webhookSecret" in payload).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "a thrown EMAIL_TEST_RATE_LIMITED",
      "reject",
      "EMAIL_TEST_RATE_LIMITED",
      "emailSender.error.rateLimited",
    ],
    ["SMTP_HOST_FORBIDDEN", "resolve", "SMTP_HOST_FORBIDDEN", "emailSender.error.hostForbidden"],
    ["EMAIL_TEST_AUTH_FAILED", "resolve", "EMAIL_TEST_AUTH_FAILED", "emailSender.error.authFailed"],
    ["an unknown failure code", "resolve", "EMAIL_TEST_FAILED", "emailSender.test.failed"],
  ] as const)(
    "shows a friendly message for %s in the test-email form",
    async (_label, how, code, key) => {
      if (how === "reject") mocks.sendCompanyTestEmail.mockRejectedValue(new Error(code));
      else mocks.sendCompanyTestEmail.mockResolvedValue({ ok: false, error: code });
      mount({
        option: "platform",
        mode: "platform",
        from: '"Danat" <noreply@ijary.app>',
        replyTo: "info@danat.kw",
        configured: true,
        platformAvailable: true,
        last4: {},
      });
      await settle();

      const recipientInput = container.querySelector("#company-email-test-to") as HTMLInputElement;
      await act(async () => {
        setInputValue(recipientInput, "admin@company.kw");
      });

      const testForm = recipientInput.closest("form")!;
      await act(async () => {
        testForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await settle();

      expect(mocks.sendCompanyTestEmail).toHaveBeenCalledWith({
        data: { to: "admin@company.kw" },
      });
      expect(container.textContent).toContain(dictionaries.ar[key]);
      expect(container.textContent).not.toContain(code);
    },
  );

  it("refuses to save an SMTP port outside 25/465/587/2525", async () => {
    mount({
      option: "smtp",
      mode: "own",
      from: "billing@company.kw",
      replyTo: null,
      configured: true,
      platformAvailable: true,
      last4: { password: "abcd" },
      smtp: { host: "smtp.company.kw", port: 587, user: "mailer" },
    });
    await settle();

    const portInput = container.querySelector("#email-smtp-port") as HTMLInputElement;
    await act(async () => {
      setInputValue(portInput, "6379");
    });
    const saveButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(dictionaries.ar["emailSender.saveButton"]),
    );
    await act(async () => {
      saveButton!.click();
    });
    await settle();

    expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();
    expect(container.textContent).toContain(dictionaries.ar["emailSender.error.invalidPort"]);
  });

  it("shows the webhook URL as soon as Resend is picked, before the first Resend save", async () => {
    mount({
      option: "platform",
      mode: "platform",
      from: '"Danat" <noreply@ijary.app>',
      replyTo: null,
      configured: true,
      platformAvailable: true,
      last4: {},
      webhookPath: "/api/public/webhooks/resend/company-1",
    });
    await settle();

    const resendRadio = container.querySelector("#email-option-resend") as HTMLButtonElement;
    await act(async () => {
      resendRadio.click();
    });
    await settle();

    const webhookUrlInput = container.querySelector(
      "#email-resend-webhook-url",
    ) as HTMLInputElement | null;
    expect(webhookUrlInput?.value).toBe(
      `${window.location.origin}/api/public/webhooks/resend/company-1`,
    );
  });

  it("disables the platform option for a company on its own sender when the platform is down", async () => {
    mount({
      option: "smtp",
      mode: "own",
      from: "billing@company.kw",
      replyTo: null,
      configured: true,
      platformAvailable: false,
      last4: { password: "abcd" },
      smtp: { host: "smtp.company.kw", port: 587, user: "mailer" },
    });
    await settle();

    const platformRadio = container.querySelector("#email-option-platform") as HTMLButtonElement;
    expect(platformRadio.disabled).toBe(true);
  });
});
