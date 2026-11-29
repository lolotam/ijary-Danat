/**
 * @vitest-environment jsdom
 *
 * يختبر بطاقة إعدادات البريد للشركة: الخيارات الثلاثة، عدم تعبئة الأسرار،
 * تعطيل خيار المنصة عند عدم التوفّر، إسقاط الأسرار الفارغة عند الحفظ، مسودة «من»
 * لكل مزوّد، بقاء التعديلات بعد إعادة الجلب، ومحرّر شعار البريد.
 */
import { act, type ComponentProps } from "react";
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

vi.mock("@/hooks/useIntegrationVisibility", () => ({
  useIntegrationVisibility: () => ({
    isLoading: false,
    isError: false,
    isVisible: () => true,
  }),
}));

// The real input uploads to Storage; a plain text box is enough to drive the draft.
vi.mock("@/components/admin/ImageSourceInput", () => ({
  ImageSourceInput: ({
    value,
    onChange,
    inputId,
  }: {
    value: string;
    onChange: (url: string) => void;
    inputId?: string;
  }) => <input id={inputId} value={value} onChange={(event) => onChange(event.target.value)} />,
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

type CardProps = ComponentProps<typeof CompanyEmailSettingsCard>;

const PLATFORM_STATUS: EmailSenderStatus = {
  option: "platform",
  mode: "platform",
  from: '"Danat" <noreply@ijary.app>',
  replyTo: "info@danat.kw",
  configured: true,
  platformAvailable: true,
  last4: {},
  savedFrom: {},
  revision: { option: "platform", resend: null, smtp: null },
};

let container: HTMLDivElement;
let root: Root;

/** يرسم البطاقة (أو يعيد رسمها) بالخصائص المعطاة داخل مزوّد الترجمة العربية. */
function render(props: Partial<CardProps> & { status: EmailSenderStatus }): void {
  act(() => {
    root.render(
      <I18nProvider>
        <CompanyEmailSettingsCard failed={false} loading={false} {...props} />
      </I18nProvider>,
    );
  });
}

/** يرسم البطاقة بالحالة المعطاة في حاوية جديدة. */
function mount(status: EmailSenderStatus, props: Partial<CardProps> = {}): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  render({ status, ...props });
}

/** ينتظر استقرار التأثيرات والوعود بعد التفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** يغيّر قيمة حقل إدخال في DOM مع إطلاق حدث React المناسب. */
async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** يعيد حقل إدخال بمعرّفه. */
function inputById(id: string): HTMLInputElement {
  return container.querySelector(`#${id}`) as HTMLInputElement;
}

/** يعيد الزرّ الذي يحمل نصّ مفتاح الترجمة المعطى. */
function buttonByText(key: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((btn) =>
    btn.textContent?.includes(dictionaries.ar[key]),
  );
  if (!button) throw new Error(`no button for ${key}`);
  return button;
}

/** يضغط عنصراً وينتظر استقرار الوعود. */
async function click(element: Element): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
  await settle();
}

describe("CompanyEmailSettingsCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saveCompanyEmailSettings.mockResolvedValue({ option: "resend", secretsVersion: 2 });
    mocks.sendCompanyTestEmail.mockResolvedValue({
      ok: true,
      from: "billing@company.kw",
      replyTo: null,
      revision: { option: "resend", resend: 3, smtp: null },
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("renders all three email options", async () => {
    mount(PLATFORM_STATUS);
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
      ...PLATFORM_STATUS,
      mode: "none",
      reason: "platform_unavailable",
      from: null,
      configured: false,
      platformAvailable: false,
    });
    await settle();

    const platformRadio = container.querySelector("#email-option-platform") as HTMLButtonElement;
    expect(platformRadio.disabled).toBe(true);
    expect(container.textContent).toContain(
      dictionaries.ar["emailSender.option.platformUnavailable"],
    );
  });

  it("shows paused badge and note when saved own option is hidden on the platform", async () => {
    mount({
      option: "resend",
      mode: "none",
      reason: "integration_hidden",
      from: null,
      replyTo: "info@company.kw",
      configured: false,
      platformAvailable: true,
      last4: { apiKey: "9876" },
      savedFrom: { resend: "billing@company.kw" },
      revision: { option: "resend", resend: 3, smtp: null },
    });
    await settle();

    expect(container.textContent).toContain(
      dictionaries.ar["integrationVisibility.emailPausedBadge"],
    );
    expect(container.textContent).toContain(
      dictionaries.ar["integrationVisibility.emailPausedNote"],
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
        savedFrom: { resend: "billing@company.kw" },
        revision: { option: "resend", resend: 3, smtp: null },
        webhookPath: "/api/public/webhooks/resend/company-1",
      },
      { onSaved },
    );
    await settle();

    const apiKeyInput = inputById("email-resend-api-key");
    const webhookSecretInput = inputById("email-resend-webhook-secret");

    expect(apiKeyInput.type).toBe("password");
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.placeholder).toBe("•••• 9876");

    expect(webhookSecretInput.type).toBe("password");
    expect(webhookSecretInput.value).toBe("");
    expect(webhookSecretInput.placeholder).toBe("•••• 4321");

    expect(inputById("email-resend-webhook-url").value).toBe(
      `${window.location.origin}/api/public/webhooks/resend/company-1`,
    );

    await click(buttonByText("emailSender.saveButton"));

    expect(mocks.saveCompanyEmailSettings).toHaveBeenCalledTimes(1);
    const payload = mocks.saveCompanyEmailSettings.mock.calls[0][0].data;
    expect(payload).toEqual({
      option: "resend",
      fromEmail: "billing@company.kw",
      expectedRevision: { option: "resend", resend: 3, smtp: null },
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  describe("stale-form protection", () => {
    const RESEND_STATUS: EmailSenderStatus = {
      option: "resend",
      mode: "own",
      from: "billing@company.kw",
      replyTo: null,
      configured: true,
      platformAvailable: true,
      last4: { apiKey: "9876" },
      savedFrom: { resend: "billing@company.kw" },
      revision: { option: "resend", resend: 3, smtp: null },
    };

    /** يضغط زرّ الحفظ ويعيد `expectedRevision` من آخر حمولة أُرسلت. */
    async function savedRevision(): Promise<unknown> {
      await click(buttonByText("emailSender.saveButton"));
      return mocks.saveCompanyEmailSettings.mock.calls.at(-1)?.[0].data.expectedRevision;
    }

    it("keeps the loaded revision when another admin's save arrives while edits are pending", async () => {
      mount(RESEND_STATUS);
      await settle();

      await type(inputById("email-resend-from"), "edited@company.kw");
      render({
        status: { ...RESEND_STATUS, revision: { option: "resend", resend: 4, smtp: null } },
      });
      await settle();

      // The edits were made against revision 3; the server refuses that save.
      expect(await savedRevision()).toEqual({ option: "resend", resend: 3, smtp: null });
    });

    it("adopts a refetched revision when the form has no edits", async () => {
      mount(RESEND_STATUS);
      await settle();

      render({
        status: { ...RESEND_STATUS, revision: { option: "resend", resend: 4, smtp: null } },
      });
      await settle();

      expect(await savedRevision()).toEqual({ option: "resend", resend: 4, smtp: null });
    });

    it("sends the version its own save returned for edits typed before the refetch", async () => {
      mocks.saveCompanyEmailSettings.mockResolvedValue({ option: "resend", secretsVersion: 4 });
      mount(RESEND_STATUS);
      await settle();
      await click(buttonByText("emailSender.saveButton"));

      await type(inputById("email-resend-from"), "later@company.kw");

      expect(await savedRevision()).toEqual({ option: "resend", resend: 4, smtp: null });
    });

    it.each([
      ["EMAIL_SETTINGS_CONFLICT", "emailSender.error.settingsConflict"],
      ["EMAIL_SETTINGS_READ_FAILED", "common.error"],
    ])("maps %s to its translated message only", async (code, key) => {
      mocks.saveCompanyEmailSettings.mockRejectedValue(new Error(code));
      mount(RESEND_STATUS);
      await settle();

      await click(buttonByText("emailSender.saveButton"));

      expect(container.textContent).toContain(dictionaries.ar[key]);
      expect(container.textContent).not.toContain(code);
    });

    it("reloads values and revision together after a conflict, so the next save is current", async () => {
      // Another admin switched the company to SMTP after this form was loaded.
      const fresh: EmailSenderStatus = {
        ...RESEND_STATUS,
        option: "smtp",
        last4: { apiKey: "9876", password: "abcd" },
        smtp: { host: "smtp.company.kw", port: 587, user: "mailer" },
        savedFrom: { resend: "billing@company.kw", smtp: "mailer@company.kw" },
        revision: { option: "smtp", resend: 3, smtp: 1 },
      };
      const onReload = vi.fn().mockResolvedValue(fresh);
      mocks.saveCompanyEmailSettings.mockRejectedValueOnce(new Error("EMAIL_SETTINGS_CONFLICT"));
      mount(RESEND_STATUS, { onReload });
      await settle();
      await type(inputById("email-resend-from"), "stale@company.kw");
      await click(buttonByText("emailSender.saveButton"));

      await click(buttonByText("emailSender.reloadSettings"));

      expect(onReload).toHaveBeenCalledTimes(1);
      expect(inputById("email-smtp-from").value).toBe("mailer@company.kw");
      expect(() => buttonByText("emailSender.reloadSettings")).toThrow();
      mocks.saveCompanyEmailSettings.mockResolvedValueOnce({ option: "smtp", secretsVersion: 1 });
      await click(buttonByText("emailSender.saveButton"));
      expect(mocks.saveCompanyEmailSettings.mock.calls.at(-1)?.[0].data).toMatchObject({
        option: "smtp",
        fromEmail: "mailer@company.kw",
        expectedRevision: { option: "smtp", resend: 3, smtp: 1 },
      });
    });

    /** يرسم البطاقة بعد حفظ رُفض بتعارض، فيظهر زرّ إعادة التحميل. */
    async function mountAfterConflict(onReload: CardProps["onReload"]): Promise<void> {
      mocks.saveCompanyEmailSettings.mockRejectedValueOnce(new Error("EMAIL_SETTINGS_CONFLICT"));
      mount(RESEND_STATUS, { onReload });
      await settle();
      await click(buttonByText("emailSender.saveButton"));
    }

    it("locks the fields, Save and Test while a reload runs, so no save can start", async () => {
      let finishReload: (status: EmailSenderStatus) => void = () => undefined;
      await mountAfterConflict(
        () =>
          new Promise((resolve) => {
            finishReload = resolve;
          }),
      );
      mocks.saveCompanyEmailSettings.mockClear();

      await click(buttonByText("emailSender.reloadSettings"));

      expect(inputById("email-resend-from").disabled).toBe(true);
      expect(inputById("company-email-test-to").disabled).toBe(true);
      expect(buttonByText("emailSender.saveButton").disabled).toBe(true);
      expect(buttonByText("emailSender.reloadSettings").disabled).toBe(true);
      await act(async () => {
        container.querySelector("form")?.requestSubmit();
      });
      await settle();
      expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();

      await act(async () => finishReload(RESEND_STATUS));
      await settle();
      expect(inputById("email-resend-from").disabled).toBe(false);
    });

    it("keeps the form and the reload action after a failed reload, with an inline error", async () => {
      const onReload = vi.fn().mockRejectedValue(new Error("network down"));
      await mountAfterConflict(onReload);

      await click(buttonByText("emailSender.reloadSettings"));
      // The route reports the failed refetch while its cached status is kept.
      render({ status: RESEND_STATUS, failed: true, onReload });
      await settle();

      expect(inputById("email-resend-from")).not.toBeNull();
      expect(container.textContent).toContain(dictionaries.ar["emailSender.reloadError"]);
      expect(container.textContent).not.toContain(dictionaries.ar["emailSender.loadError"]);
      expect(buttonByText("emailSender.reloadSettings").disabled).toBe(false);
    });
  });

  it("shows the full-card load error only when no status was ever loaded", async () => {
    mount(undefined as unknown as EmailSenderStatus, { failed: true });
    await settle();

    expect(container.textContent).toContain(dictionaries.ar["emailSender.loadError"]);
    expect(container.querySelector("form")).toBeNull();
  });

  it.each([
    ["EMAIL_TEST_RATE_LIMITED", "resolve", "EMAIL_TEST_RATE_LIMITED"],
    ["EMAIL_TEST_HOST_FORBIDDEN", "resolve", "EMAIL_TEST_HOST_FORBIDDEN"],
    ["EMAIL_TEST_AUTH_FAILED", "resolve", "EMAIL_TEST_AUTH_FAILED"],
    ["an unknown failure code", "resolve", "EMAIL_TEST_FAILED"],
    ["a thrown error carrying raw text", "reject", "connect ECONNREFUSED 10.0.0.5"],
  ] as const)(
    "shows a translated message for %s in the test-email form",
    async (_label, how, code) => {
      if (how === "reject") mocks.sendCompanyTestEmail.mockRejectedValue(new Error(code));
      else mocks.sendCompanyTestEmail.mockResolvedValue({ ok: false, error: code });
      const key =
        how === "resolve" && code !== "EMAIL_TEST_FAILED"
          ? `emailSender.testError.${code}`
          : "emailSender.test.failed";
      mount(PLATFORM_STATUS);
      await settle();

      const recipientInput = inputById("company-email-test-to");
      await type(recipientInput, "admin@company.kw");
      await act(async () => {
        recipientInput
          .closest("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await settle();

      expect(mocks.sendCompanyTestEmail).toHaveBeenCalledWith({
        data: { to: "admin@company.kw" },
      });
      expect(dictionaries.ar[key]).toBeTruthy();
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
      savedFrom: { smtp: "billing@company.kw" },
      revision: { option: "smtp", resend: null, smtp: null },
    });
    await settle();

    await type(inputById("email-smtp-port"), "6379");
    await click(buttonByText("emailSender.saveButton"));

    expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();
    expect(container.textContent).toContain(dictionaries.ar["emailSender.error.invalidPort"]);
  });

  it("shows the webhook URL as soon as Resend is picked, before the first Resend save", async () => {
    mount({ ...PLATFORM_STATUS, webhookPath: "/api/public/webhooks/resend/company-1" });
    await settle();

    await click(container.querySelector("#email-option-resend")!);

    expect(inputById("email-resend-webhook-url")?.value).toBe(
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
      savedFrom: { smtp: "billing@company.kw" },
      revision: { option: "smtp", resend: null, smtp: null },
    });
    await settle();

    const platformRadio = container.querySelector("#email-option-platform") as HTMLButtonElement;
    expect(platformRadio.disabled).toBe(true);
  });

  it("keeps a separate From draft per provider and saves the one for the chosen option", async () => {
    mount({
      option: "resend",
      mode: "own",
      from: "billing@company.kw",
      replyTo: null,
      configured: true,
      platformAvailable: true,
      last4: { apiKey: "9876", password: "abcd" },
      smtp: { host: "smtp.company.kw", port: 587, user: "mailer" },
      savedFrom: { resend: "billing@company.kw", smtp: "mailer@company.kw" },
      revision: { option: "resend", resend: null, smtp: null },
    });
    await settle();
    expect(inputById("email-resend-from").value).toBe("billing@company.kw");

    await type(inputById("email-resend-from"), "draft@company.kw");
    await click(container.querySelector("#email-option-smtp")!);

    expect(inputById("email-smtp-from").value).toBe("mailer@company.kw");
    await click(buttonByText("emailSender.saveButton"));
    expect(mocks.saveCompanyEmailSettings.mock.calls[0][0].data).toMatchObject({
      option: "smtp",
      fromEmail: "mailer@company.kw",
      // The revision the form was built from, with no SMTP row yet: smtp is null.
      expectedRevision: { option: "resend", resend: null, smtp: null },
    });
  });

  it("keeps an edit made after a save when the refetched status arrives", async () => {
    const status: EmailSenderStatus = {
      option: "resend",
      mode: "own",
      from: "billing@company.kw",
      replyTo: null,
      configured: true,
      platformAvailable: true,
      last4: { apiKey: "9876" },
      savedFrom: { resend: "billing@company.kw" },
      revision: { option: "resend", resend: null, smtp: null },
    };
    mount(status);
    await settle();
    await click(buttonByText("emailSender.saveButton"));

    await type(inputById("email-resend-from"), "later@company.kw");
    render({ status: { ...status, last4: { apiKey: "1111" } } });
    await settle();

    expect(inputById("email-resend-from").value).toBe("later@company.kw");
    expect(inputById("email-resend-api-key").placeholder).toBe("•••• 1111");
  });

  it("hides the test-email form from a user who cannot save", async () => {
    mount(PLATFORM_STATUS, { canSave: false });
    await settle();

    expect(container.querySelector("#company-email-test-to")).toBeNull();
  });

  it.each([
    ["saves a new logo URL", "https://cdn.company.kw/new.png", "https://cdn.company.kw/new.png"],
    ["stores null when the logo is cleared", "   ", null],
  ] as const)("email logo editor %s", async (_label, typed, saved) => {
    const onSaveEmailLogo = vi.fn().mockResolvedValue(undefined);
    mount(PLATFORM_STATUS, { emailLogoUrl: "https://cdn.company.kw/logo.png", onSaveEmailLogo });
    await settle();
    expect(buttonByText("emailSender.logo.save").disabled).toBe(true);
    // The visible label names the URL field for assistive technology.
    expect(container.querySelector('label[for="company-email-logo-url"]')).not.toBeNull();

    await type(inputById("company-email-logo-url"), typed);
    await click(buttonByText("emailSender.logo.save"));

    expect(onSaveEmailLogo).toHaveBeenCalledWith(saved);
  });

  it("locks the option radios while a save is in flight, so the reset cannot undo a new pick", async () => {
    let finishSave: (value: unknown) => void = () => undefined;
    mocks.saveCompanyEmailSettings.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    mount(PLATFORM_STATUS);
    await settle();

    await click(buttonByText("emailSender.saveButton"));
    const radios = ["platform", "resend", "smtp"].map(
      (option) => container.querySelector(`#email-option-${option}`) as HTMLButtonElement,
    );
    expect(radios.map((radio) => radio.disabled)).toEqual([true, true, true]);

    await act(async () => finishSave({ option: "platform", secretsVersion: 0 }));
    await settle();
    expect(radios.map((radio) => radio.disabled)).toEqual([false, false, false]);
  });

  it("keeps a logo URL typed while the previous logo save was still running", async () => {
    let finishSave: () => void = () => undefined;
    const onSaveEmailLogo = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    mount(PLATFORM_STATUS, { emailLogoUrl: "https://cdn.company.kw/logo.png", onSaveEmailLogo });
    await settle();

    await type(inputById("company-email-logo-url"), "https://cdn.company.kw/first.png");
    await click(buttonByText("emailSender.logo.save"));
    await type(inputById("company-email-logo-url"), "https://cdn.company.kw/second.png");
    await act(async () => finishSave());
    await settle();

    expect(onSaveEmailLogo).toHaveBeenCalledWith("https://cdn.company.kw/first.png");
    expect(inputById("company-email-logo-url").value).toBe("https://cdn.company.kw/second.png");
  });

  it("shows no logo editor without the company.update save handler", async () => {
    mount(PLATFORM_STATUS);
    await settle();

    expect(container.querySelector("#company-email-logo-url")).toBeNull();
  });
});
