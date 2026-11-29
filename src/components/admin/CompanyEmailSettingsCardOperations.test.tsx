/**
 * @vitest-environment jsdom
 *
 * يختبر تسلسل عمليات بطاقة إعدادات البريد: قفل الحفظ من لحظة الإرسال قبل التحقق،
 * وقفل البريد الاختباري المشترك مع الحفظ وإعادة التحميل، ومسح ناتج الاختبار عند تغيّر
 * الإعدادات المحفوظة، وتحذير التحديث الفاشل، وقاعدة المنفذ في النموذج.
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
  // Awaited before every form validation; a test holds it to land work in between.
  validationGate: vi.fn(async () => undefined),
}));

vi.mock("@/fns/companyEmailSettings", () => ({
  saveCompanyEmailSettings: mocks.saveCompanyEmailSettings,
  sendCompanyTestEmail: mocks.sendCompanyTestEmail,
}));

// The real resolver, only made to wait for `validationGate` first.
vi.mock("@hookform/resolvers/zod", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hookform/resolvers/zod")>();
  return {
    ...actual,
    zodResolver: ((...args: Parameters<typeof actual.zodResolver>) => {
      const resolver = actual.zodResolver(...args);
      return async (...input: Parameters<typeof resolver>) => {
        await mocks.validationGate();
        return resolver(...input);
      };
    }) as typeof actual.zodResolver,
  };
});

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

const NEWER_RESEND_STATUS: EmailSenderStatus = {
  ...RESEND_STATUS,
  savedFrom: { resend: "newer@company.kw" },
  revision: { option: "resend", resend: 4, smtp: null },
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

/** يرسم البطاقة بالحالة المعطاة في حاوية جديدة وينتظر استقرارها. */
async function mount(status: EmailSenderStatus, props: Partial<CardProps> = {}): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  render({ status, ...props });
  await settle();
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

/** يعيد نموذج البريد الاختباري (النموذج الثاني في البطاقة). */
function testForm(): HTMLFormElement {
  return inputById("company-email-test-to").form as HTMLFormElement;
}

/** يعيد وعداً معلّقاً ودالة حلّه، لإنهاء عملية في لحظة يختارها الاختبار. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** يرسم البطاقة بعد حفظ رُفض بتعارض، فيظهر زرّ إعادة التحميل. */
async function mountAfterConflict(onReload: CardProps["onReload"]): Promise<void> {
  mocks.saveCompanyEmailSettings.mockRejectedValueOnce(new Error("EMAIL_SETTINGS_CONFLICT"));
  await mount(RESEND_STATUS, { onReload });
  await click(buttonByText("emailSender.saveButton"));
}

describe("CompanyEmailSettingsCard operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validationGate.mockImplementation(async () => undefined);
    mocks.saveCompanyEmailSettings.mockResolvedValue({ option: "resend", secretsVersion: 4 });
    mocks.sendCompanyTestEmail.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  describe("save lock taken at the submit event", () => {
    it("never pairs the validated values with a refetch's revision, and frees the lock", async () => {
      const gate = deferred<undefined>();
      mocks.validationGate.mockImplementationOnce(() => gate.promise);
      await mount(RESEND_STATUS);

      await click(buttonByText("emailSender.saveButton"));
      // Another admin's save lands while validation runs; the form has no edits.
      render({ status: NEWER_RESEND_STATUS });
      await settle();
      await act(async () => gate.resolve(undefined));
      await settle();
      // react-hook-form drops a submission whose form was reset meanwhile.
      expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();

      await click(buttonByText("emailSender.saveButton"));
      expect(mocks.saveCompanyEmailSettings.mock.calls[0][0].data).toMatchObject({
        fromEmail: "newer@company.kw",
        expectedRevision: { option: "resend", resend: 4, smtp: null },
      });
    });

    it("locks the fields, Save, Test and Reload from the submit event, before validation ends", async () => {
      await mountAfterConflict(vi.fn().mockResolvedValue(RESEND_STATUS));
      const gate = deferred<undefined>();
      mocks.validationGate.mockImplementationOnce(() => gate.promise);
      const save = container.querySelector('button[type="submit"]') as HTMLButtonElement;

      await act(async () => {
        container.querySelector("form")?.requestSubmit();
      });

      expect(inputById("email-resend-from").disabled).toBe(true);
      expect(inputById("company-email-test-to").disabled).toBe(true);
      expect(save.disabled).toBe(true);
      expect(buttonByText("emailSender.reloadSettings").disabled).toBe(true);
      await act(async () => gate.resolve(undefined));
      await settle();
      expect(inputById("email-resend-from").disabled).toBe(false);
    });

    it("refuses a reload clicked while the save is still validating", async () => {
      const onReload = vi.fn().mockResolvedValue(NEWER_RESEND_STATUS);
      await mountAfterConflict(onReload);
      const gate = deferred<undefined>();
      mocks.validationGate.mockImplementationOnce(() => gate.promise);

      await act(async () => {
        container.querySelector("form")?.requestSubmit();
      });
      await click(buttonByText("emailSender.reloadSettings"));
      await act(async () => gate.resolve(undefined));
      await settle();

      expect(onReload).not.toHaveBeenCalled();
      expect(mocks.saveCompanyEmailSettings).toHaveBeenCalledTimes(2);
    });

    it("releases the lock after an invalid submission, so a corrected one saves", async () => {
      await mount({
        ...RESEND_STATUS,
        option: "smtp",
        smtp: { host: "smtp.company.kw", port: 587, user: "mailer" },
        savedFrom: { smtp: "mailer@company.kw" },
        revision: { option: "smtp", resend: null, smtp: 1 },
      });

      // Number("") is 0 and Number("5.87e2") is 587; neither is a typed port.
      for (const port of ["", "5.87e2"]) {
        await type(inputById("email-smtp-port"), port);
        await click(buttonByText("emailSender.saveButton"));
      }
      expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();
      expect(container.textContent).toContain(dictionaries.ar["emailSender.error.invalidPort"]);

      await type(inputById("email-smtp-port"), "2525");
      await click(buttonByText("emailSender.saveButton"));
      expect(mocks.saveCompanyEmailSettings.mock.calls[0][0].data).toMatchObject({ port: 2525 });
    });
  });

  it("shows a blank port, not 587, for a legacy row whose host and port are env references", async () => {
    await mount({
      ...RESEND_STATUS,
      option: "smtp",
      smtp: { host: "", port: null, user: "" },
      revision: { option: "smtp", resend: null, smtp: 1 },
    });

    expect(inputById("email-smtp-port").value).toBe("");
  });

  describe("test email and the operation lock", () => {
    it("makes no server call when the test form is submitted during a reload", async () => {
      const reload = deferred<EmailSenderStatus | undefined>();
      await mountAfterConflict(() => reload.promise);
      await type(inputById("company-email-test-to"), "owner@company.kw");

      await click(buttonByText("emailSender.reloadSettings"));
      await act(async () => {
        testForm().requestSubmit();
      });
      await settle();

      expect(mocks.sendCompanyTestEmail).not.toHaveBeenCalled();
      await act(async () => reload.resolve(RESEND_STATUS));
      await settle();
    });

    it("disables Save and Reload while a test sends, and leaves the fields editable", async () => {
      const send = deferred<{ ok: true }>();
      await mountAfterConflict(vi.fn().mockResolvedValue(RESEND_STATUS));
      mocks.saveCompanyEmailSettings.mockClear();
      mocks.sendCompanyTestEmail.mockReturnValueOnce(send.promise);
      await type(inputById("company-email-test-to"), "owner@company.kw");

      await act(async () => {
        testForm().requestSubmit();
      });
      await settle();

      expect(buttonByText("emailSender.saveButton").disabled).toBe(true);
      expect(buttonByText("emailSender.reloadSettings").disabled).toBe(true);
      expect(inputById("email-resend-from").disabled).toBe(false);
      await act(async () => {
        container.querySelector("form")?.requestSubmit();
      });
      await settle();
      expect(mocks.saveCompanyEmailSettings).not.toHaveBeenCalled();

      await act(async () => send.resolve({ ok: true }));
      await settle();
      expect(buttonByText("emailSender.saveButton").disabled).toBe(false);
    });

    it("drops a test result sent before a refetch changed the revision, even when it returns", async () => {
      const send = deferred<{ ok: true }>();
      mocks.sendCompanyTestEmail.mockReturnValueOnce(send.promise);
      await mount(RESEND_STATUS);
      await type(inputById("company-email-test-to"), "owner@company.kw");
      const success = dictionaries.ar["emailSender.test.success"];

      await act(async () => {
        testForm().requestSubmit();
      });
      render({ status: NEWER_RESEND_STATUS });
      await settle();
      await act(async () => send.resolve({ ok: true }));
      await settle();
      expect(container.textContent).not.toContain(success);
      expect(inputById("company-email-test-to").disabled).toBe(false);

      // A -> B -> A: a stale refetch restoring the sent revision must not revive it.
      render({ status: RESEND_STATUS });
      await settle();
      expect(container.textContent).not.toContain(success);
    });

    it("clears a test result when the saved revision changes, and only then", async () => {
      await mount(RESEND_STATUS);
      await type(inputById("company-email-test-to"), "owner@company.kw");
      await act(async () => {
        testForm().requestSubmit();
      });
      await settle();
      const success = dictionaries.ar["emailSender.test.success"];
      expect(container.textContent).toContain(success);

      render({ status: { ...RESEND_STATUS } });
      await settle();
      expect(container.textContent).toContain(success);

      render({ status: NEWER_RESEND_STATUS });
      await settle();
      expect(container.textContent).not.toContain(success);
    });

    it("clears a test result when Reply-To changes without a new revision", async () => {
      await mount(RESEND_STATUS);
      await type(inputById("company-email-test-to"), "owner@company.kw");
      await act(async () => {
        testForm().requestSubmit();
      });
      await settle();
      const success = dictionaries.ar["emailSender.test.success"];
      expect(container.textContent).toContain(success);

      render({ status: { ...RESEND_STATUS, replyTo: "office@company.kw" } });
      await settle();
      expect(container.textContent).not.toContain(success);
    });

    it("waits for the post-save refetch, then keeps the result of a test sent after it", async () => {
      await mount(RESEND_STATUS);
      await click(buttonByText("emailSender.saveButton"));
      // Saved at resend 4 while the card still shows resend 3.
      expect(inputById("company-email-test-to").disabled).toBe(true);

      render({ status: NEWER_RESEND_STATUS });
      await settle();
      expect(inputById("company-email-test-to").disabled).toBe(false);
      await type(inputById("company-email-test-to"), "owner@company.kw");
      await act(async () => {
        testForm().requestSubmit();
      });
      await settle();
      const success = dictionaries.ar["emailSender.test.success"];
      expect(container.textContent).toContain(success);

      render({ status: { ...NEWER_RESEND_STATUS } });
      await settle();
      expect(container.textContent).toContain(success);
    });
  });

  describe("failed refetch with a cached status", () => {
    const warning = dictionaries.ar["emailSender.refreshWarning"];

    it("shows a non-blocking refresh warning above the cached form", async () => {
      await mount(RESEND_STATUS, { failed: true });

      const notice = container.querySelector('[role="status"]');
      expect(notice?.textContent).toBe(warning);
      expect(inputById("email-resend-from").disabled).toBe(false);
      expect(buttonByText("emailSender.saveButton").disabled).toBe(false);
    });

    it("gives way to a more specific inline error", async () => {
      mocks.saveCompanyEmailSettings.mockRejectedValueOnce(new Error("EMAIL_SETTINGS_CONFLICT"));
      await mount(RESEND_STATUS, { failed: true });

      await click(buttonByText("emailSender.saveButton"));

      expect(container.textContent).toContain(
        dictionaries.ar["emailSender.error.settingsConflict"],
      );
      expect(container.textContent).not.toContain(warning);
    });
  });
});
