/**
 * @vitest-environment jsdom
 *
 * شاشة العامل الثاني مع مسار رمز الاستعادة حين لا يتوفر تطبيق المصادقة.
 *
 * GoTrue and the session refresh are faked at the Supabase boundary; the gate
 * preparation, both forms and the switch between them are real. A missing
 * injected callback must leave the recovery link off the screen entirely, and
 * a super admin who enrols must be handed his recovery codes before the
 * panel opens.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  listFactors: vi.fn(),
  unenroll: vi.fn(),
  enroll: vi.fn(),
  challenge: vi.fn(),
  verify: vi.fn(),
  refreshSession: vi.fn(),
}));

vi.mock("@/i18n/provider", () => {
  const value = { t: (key: string) => key, dir: "rtl", locale: "ar" };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      refreshSession: () => api.refreshSession(),
      mfa: {
        listFactors: () => api.listFactors(),
        enroll: (args: unknown) => api.enroll(args),
        unenroll: (args: unknown) => api.unenroll(args),
        challenge: (args: unknown) => api.challenge(args),
        verify: (args: unknown) => api.verify(args),
      },
    },
  },
}));

const { SecondFactorScreen } = await import("@/components/auth/SecondFactorScreen");

type RedeemOutcome = { ok: true } | { ok: false; reason: "invalid" | "rate_limited" };

const RECOVERY_CODES = Array.from({ length: 10 }, (_, index) => `ABCD234${index}`);

let container: HTMLDivElement;
let root: Root;
let redeem: Mock<(code: string) => Promise<RedeemOutcome>>;
let onVerified: Mock<() => void>;
let onSignOut: Mock<() => Promise<void>>;

/** خيارات تركيب الشاشة: تسجيلٌ جديد، ومسار استعادة، وإنشاء رموز. */
interface MountOptions {
  enroll?: boolean;
  withRecovery?: boolean;
  regenerate?: Mock<() => Promise<{ codes: string[] }>>;
}

/** يعيد قائمة عامل TOTP مؤكَّد واحد كما يقرأها GoTrue. */
function verifiedFactors() {
  return {
    data: {
      all: [
        {
          id: "factor-1",
          factor_type: "totp",
          status: "verified",
          friendly_name: "IJARY",
          created_at: "2026-11-28T10:00:00Z",
          updated_at: "2026-11-28T10:00:00Z",
        },
      ],
    },
    error: null,
  };
}

/** يهيّئ حساباً بلا عامل مؤكَّد، فيلجأ إلى تسجيل عامل جديد. */
function readyEnrollment(): void {
  api.listFactors.mockResolvedValue({ data: { all: [] }, error: null });
  api.enroll.mockResolvedValue({
    data: {
      id: "factor-1",
      totp: { qr_code: "data:image/svg+xml,qr", secret: "BASE32SECRET", uri: "otpauth://x" },
    },
    error: null,
  });
}

/** يركّب الشاشة بالخيارات المطلوبة. */
async function mount(options: MountOptions = {}): Promise<void> {
  await act(async () => {
    root.render(
      <SecondFactorScreen
        inputId="admin-mfa-code"
        enrollWhenMissing={options.enroll ?? false}
        onVerified={onVerified}
        onSignOut={onSignOut}
        onRedeemRecoveryCode={options.withRecovery ? redeem : undefined}
        regenerateRecoveryCodes={options.regenerate}
      />,
    );
  });
  await settle();
}

/** ينتظر انتهاء الوعود المعلّقة وتحديثات React. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** يضغط زراً بمفتاح الترجمة المعطى. */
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

/** يضغط زراً داخل نافذة منشأة عبر portal. */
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

/** يكتب رمز التطبيق ويرسل النموذج ثم ينتظر تحديثات React. */
async function submitTotp(code: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>("#admin-mfa-code");
  if (!input) throw new Error("No TOTP input");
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
  redeem = vi.fn<(code: string) => Promise<RedeemOutcome>>();
  onVerified = vi.fn<() => void>();
  onSignOut = vi.fn<() => Promise<void>>(async () => undefined);
  api.listFactors.mockReset().mockResolvedValue(verifiedFactors());
  api.unenroll.mockReset().mockResolvedValue({ data: {}, error: null });
  api.enroll.mockReset();
  api.challenge.mockReset().mockResolvedValue({ data: { id: "challenge-1" }, error: null });
  api.verify.mockReset().mockResolvedValue({ data: {}, error: null });
  api.refreshSession.mockReset().mockResolvedValue({ data: {}, error: null });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("recovery path on the second-factor screen", () => {
  it("hides the recovery link when no redeem callback was injected", async () => {
    await mount({ withRecovery: false });

    expect(container.querySelector("#admin-mfa-code")).not.toBeNull();
    expect(container.textContent).not.toContain("mfa.recovery.useLink");
    expect(container.querySelector("#admin-mfa-code-recovery")).toBeNull();
  });

  it("switches between the authenticator form and the recovery form", async () => {
    await mount({ withRecovery: true });

    expect(container.querySelector("#admin-mfa-code")).not.toBeNull();
    expect(container.querySelector("#admin-mfa-code-recovery")).toBeNull();

    await click("mfa.recovery.useLink");
    expect(container.querySelector("#admin-mfa-code")).toBeNull();
    expect(container.querySelector("#admin-mfa-code-recovery")).not.toBeNull();
    expect(container.textContent).toContain("mfa.recovery.hint");

    await click("mfa.recovery.back");
    expect(container.querySelector("#admin-mfa-code")).not.toBeNull();
    expect(container.querySelector("#admin-mfa-code-recovery")).toBeNull();
  });

  it("hides the back-to-app-code link once a recovery code is redeemed", async () => {
    redeem.mockResolvedValue({ ok: true });
    await mount({ withRecovery: true });

    await click("mfa.recovery.useLink");
    expect(container.textContent).toContain("mfa.recovery.back");

    const input = container.querySelector<HTMLInputElement>("#admin-mfa-code-recovery");
    if (!input) throw new Error("No recovery input");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "ABCD-2345");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.requestSubmit();
    });
    await settle();

    expect(container.textContent).toContain("mfa.recovery.removed");
    expect(container.textContent).not.toContain("mfa.recovery.back");
  });
});

describe("enrolling the mandatory second factor", () => {
  it("shows the recovery codes and waits for the confirmation before opening the panel", async () => {
    readyEnrollment();
    const regenerate = vi
      .fn<() => Promise<{ codes: string[] }>>()
      .mockResolvedValue({ codes: RECOVERY_CODES });

    await mount({ enroll: true, regenerate });
    await submitTotp("123456");

    expect(regenerate).toHaveBeenCalledTimes(1);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("account.recoveryCodes.warning");
    for (const code of RECOVERY_CODES) expect(dialog?.textContent).toContain(code);
    // The panel must not open before the codes are safely kept.
    expect(onVerified).not.toHaveBeenCalled();

    await clickInDialog("account.recoveryCodes.saved");

    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it("offers no recovery code while enrolling", async () => {
    readyEnrollment();

    await mount({ enroll: true, withRecovery: true });

    expect(container.textContent).not.toContain("mfa.recovery.useLink");
  });

  it("reports a failed generation and still lets the admin continue", async () => {
    readyEnrollment();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const regenerate = vi
      .fn<() => Promise<{ codes: string[] }>>()
      .mockRejectedValue(new Error("the pepper is missing"));

    await mount({ enroll: true, regenerate });
    await submitTotp("123456");

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain("mfa.recovery.generateFailed");
    expect(onVerified).not.toHaveBeenCalled();

    await click("mfa.recovery.continue");

    expect(onVerified).toHaveBeenCalledTimes(1);
  });
});
