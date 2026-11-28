/**
 * @vitest-environment jsdom
 *
 * قسم التحقق بخطوتين في صفحة الحساب: التفعيل، الإيقاف برمز جديد، والحساب الإلزامي.
 *
 * GoTrue is faked at the client boundary; the section, its forms and the MFA
 * module are the real ones, so a skipped verification or a removal without a
 * fresh code fails here. Recovery-code generation is injected at the prop the
 * routes supply, so no server file is pulled into a component test. The session
 * is faked at the AuthProvider boundary: a support session must not touch the
 * account's factors at all.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const gotrue = vi.hoisted(() => ({
  listFactors: vi.fn(),
  enroll: vi.fn(),
  unenroll: vi.fn(),
  challenge: vi.fn(),
  verify: vi.fn(),
}));

const auth = vi.hoisted(() => ({ accessToken: "" }));
const codes = vi.hoisted(() => ({ regenerate: vi.fn() }));

const RECOVERY_CODES = Array.from({ length: 10 }, (_, index) => `ABCD234${index}`);

vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => ({ session: { access_token: auth.accessToken }, loading: false }),
}));

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      mfa: {
        listFactors: () => gotrue.listFactors(),
        enroll: (args: unknown) => gotrue.enroll(args),
        unenroll: (args: unknown) => gotrue.unenroll(args),
        challenge: (args: unknown) => gotrue.challenge(args),
        verify: (args: unknown) => gotrue.verify(args),
      },
    },
  },
}));

const { TwoFactorSettings } = await import("@/components/account/TwoFactorSettings");

/** يبني جواب `listFactors` من قائمة عوامل TOTP. */
function factors(...list: Array<{ id: string; status: "verified" | "unverified" }>) {
  return {
    data: {
      all: list.map((item) => ({
        id: item.id,
        factor_type: "totp",
        status: item.status,
        friendly_name: "IJARY",
        created_at: "2026-11-28T10:00:00Z",
        updated_at: "2026-11-28T10:00:00Z",
      })),
    },
    error: null,
  };
}

/** يبني رمز JWT غير موقّع بحمولة معيّنة، كما يقرؤه المتصفح. */
function jwtWith(claims: Record<string, unknown>): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "HS256" })}.${encode(claims)}.signature`;
}

/** يهيّئ عامل TOTP جاهزاً للتحقق ثم يعيد قراءة الحالة بعده. */
function readyFactorThenOff(): void {
  gotrue.listFactors.mockResolvedValueOnce(factors({ id: "factor-1", status: "verified" }));
  gotrue.listFactors.mockResolvedValue(factors());
}

/** يهيّئ التسجيل: لا عوامل عند القراءة الأولى، وبقايا غير مؤكَّدة عند الثانية. */
function readyEnrollment(): void {
  gotrue.listFactors
    .mockResolvedValueOnce(factors())
    .mockResolvedValueOnce(factors({ id: "stale", status: "unverified" }))
    .mockResolvedValue(factors({ id: "factor-1", status: "verified" }));
  gotrue.enroll.mockResolvedValue({
    data: {
      id: "factor-1",
      totp: { qr_code: "data:image/svg+xml,qr", secret: "BASE32SECRET", uri: "otpauth://x" },
    },
    error: null,
  });
}

let container: HTMLDivElement;
let root: Root;

/** ينتظر انتهاء الوعود المعلّقة وتحديثات React. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** يركّب القسم داخل حاوية نظيفة. */
async function mount(mandatory: boolean): Promise<void> {
  await act(async () => {
    root.render(
      <TwoFactorSettings
        mandatory={mandatory}
        regenerateRecoveryCodes={() => codes.regenerate()}
      />,
    );
  });
  await settle();
}

/** يضغط الزر الذي يحمل مفتاح الترجمة المعطى داخل الحاوية. */
async function click(label: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(label),
  );
  if (!button) throw new Error(`No button labelled ${label}`);
  await act(async () => {
    button.click();
  });
  await settle();
}

/** يضغط زراً داخل نافذة رموز الاستعادة المنشأة عبر portal. */
async function clickInDialog(label: string): Promise<void> {
  const dialog = document.querySelector('[role="dialog"]');
  const button = [...(dialog?.querySelectorAll("button") ?? [])].find((node) =>
    node.textContent?.includes(label),
  );
  if (!button) throw new Error(`No dialog button labelled ${label}`);
  await act(async () => {
    button.click();
  });
  await settle();
}

/** يكتب الرمز في الحقل ويرسل النموذج الذي يحتويه. */
async function submitCode(inputId: string, code: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`#${inputId}`);
  if (!input) throw new Error(`No input #${inputId}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.form!.requestSubmit();
  });
  await settle();
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  auth.accessToken = jwtWith({ sub: "staff-1" });
  gotrue.listFactors.mockReset();
  gotrue.enroll.mockReset();
  gotrue.unenroll.mockReset().mockResolvedValue({ data: {}, error: null });
  gotrue.challenge.mockReset().mockResolvedValue({ data: { id: "challenge-1" }, error: null });
  gotrue.verify.mockReset().mockResolvedValue({ data: {}, error: null });
  codes.regenerate.mockReset().mockResolvedValue({ codes: RECOVERY_CODES });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("turning two-step verification on", () => {
  it("shows the QR code and only reports it on once the first code is accepted", async () => {
    readyEnrollment();

    await mount(false);
    expect(container.textContent).toContain("account.2fa.statusOff");

    await click("account.2fa.enable");
    expect(gotrue.unenroll).toHaveBeenCalledWith({ factorId: "stale" });
    expect(gotrue.enroll).toHaveBeenCalledWith({ factorType: "totp", friendlyName: "IJARY" });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/svg+xml,qr");
    expect(container.textContent).toContain("BASE32SECRET");

    await submitCode("account-2fa-enroll-code", "123 456");

    expect(gotrue.verify).toHaveBeenCalledWith({
      factorId: "factor-1",
      challengeId: "challenge-1",
      code: "123456",
    });
    expect(container.textContent).toContain("account.2fa.statusOn");
    expect(container.textContent).toContain("account.2fa.enabled");
  });

  it("opens the one-time codes dialog right after a successful enrolment", async () => {
    readyEnrollment();

    await mount(false);
    await click("account.2fa.enable");
    await submitCode("account-2fa-enroll-code", "123456");

    expect(codes.regenerate).toHaveBeenCalledTimes(1);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("account.recoveryCodes.warning");
    for (const code of RECOVERY_CODES) {
      expect(dialog?.textContent).toContain(code);
    }

    await clickInDialog("account.recoveryCodes.saved");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).not.toContain(RECOVERY_CODES[0]);
  });

  it("stays in setup and says so when the first code is refused", async () => {
    gotrue.listFactors.mockResolvedValue(factors());
    gotrue.enroll.mockResolvedValue({
      data: { id: "factor-1", totp: { qr_code: "qr", secret: "S", uri: "u" } },
      error: null,
    });
    gotrue.verify.mockResolvedValue({ data: null, error: new Error("Invalid TOTP code") });

    await mount(false);
    await click("account.2fa.enable");
    await submitCode("account-2fa-enroll-code", "000000");

    expect(container.textContent).toContain("mfa.error.generic");
    expect(container.querySelector("#account-2fa-enroll-code")).not.toBeNull();
    expect(container.textContent).not.toContain("account.2fa.statusOn");
    expect(codes.regenerate).not.toHaveBeenCalled();
  });
});

describe("turning two-step verification off", () => {
  it("asks for a fresh code, verifies it, then removes the factor", async () => {
    readyFactorThenOff();

    await mount(false);
    await click("account.2fa.disable");
    expect(gotrue.unenroll).not.toHaveBeenCalled();

    await submitCode("account-2fa-disable-code", "654321");

    expect(gotrue.verify).toHaveBeenCalledWith({
      factorId: "factor-1",
      challengeId: "challenge-1",
      code: "654321",
    });
    expect(gotrue.unenroll).toHaveBeenCalledWith({ factorId: "factor-1" });
    expect(container.textContent).toContain("account.2fa.statusOff");
  });

  it("rejects a malformed code without calling GoTrue", async () => {
    gotrue.listFactors.mockResolvedValue(factors({ id: "factor-1", status: "verified" }));

    await mount(false);
    await click("account.2fa.disable");
    await submitCode("account-2fa-disable-code", "12ab");

    expect(container.textContent).toContain("mfa.error.code");
    expect(gotrue.challenge).not.toHaveBeenCalled();
    expect(gotrue.unenroll).not.toHaveBeenCalled();
  });

  it("offers no way to turn it off when it is mandatory", async () => {
    gotrue.listFactors.mockResolvedValue(factors({ id: "factor-1", status: "verified" }));

    await mount(true);

    expect(container.textContent).toContain("account.2fa.statusOn");
    expect(container.textContent).toContain("account.2fa.mandatory");
    expect(container.textContent).not.toContain("account.2fa.disable");
  });

  it("offers enrolment on a mandatory account that has lost its factor", async () => {
    gotrue.listFactors.mockResolvedValue(factors());

    await mount(true);

    expect(container.textContent).toContain("account.2fa.enable");
  });
});

describe("replacing recovery codes", () => {
  it("asks for confirmation before showing a new set", async () => {
    gotrue.listFactors.mockResolvedValue(factors({ id: "factor-1", status: "verified" }));
    vi.spyOn(window, "confirm").mockReturnValue(true);

    await mount(false);
    await click("account.2fa.regenerate");

    expect(window.confirm).toHaveBeenCalledWith("account.2fa.regenerateConfirm");
    expect(codes.regenerate).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(RECOVERY_CODES[0]);
  });

  it("keeps the old set when the confirmation is declined", async () => {
    gotrue.listFactors.mockResolvedValue(factors({ id: "factor-1", status: "verified" }));
    vi.spyOn(window, "confirm").mockReturnValue(false);

    await mount(false);
    await click("account.2fa.regenerate");

    expect(codes.regenerate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows an error and opens no dialog when the codes cannot be created", async () => {
    gotrue.listFactors.mockResolvedValue(factors({ id: "factor-1", status: "verified" }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    codes.regenerate.mockRejectedValue(new Error("the pepper is missing"));

    await mount(false);
    await click("account.2fa.regenerate");

    expect(container.textContent).toContain("account.2fa.recoveryFailed");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).not.toContain(RECOVERY_CODES[0]);
  });
});

describe("during a support session", () => {
  it("shows the notice and leaves the account's factors and codes alone", async () => {
    auth.accessToken = jwtWith({
      sub: "staff-1",
      impersonator: "admin-1",
      impersonation_session: "imp-1",
    });

    await mount(false);

    expect(container.textContent).toContain("account.2fa.supportSession");
    // The section renders no button at all, so neither "enable" nor "disable"
    // is on the screen to be pressed.
    expect([...container.querySelectorAll("button")].map((node) => node.textContent)).toEqual([]);
    expect(gotrue.listFactors).not.toHaveBeenCalled();
    expect(gotrue.enroll).not.toHaveBeenCalled();
    expect(gotrue.unenroll).not.toHaveBeenCalled();
    expect(codes.regenerate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
