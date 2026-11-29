/**
 * @vitest-environment jsdom
 *
 * سلوك لوحة المشرف العام: العامل الثاني وسجل التدقيق.
 *
 * Supabase and the router are system boundaries; the guard decision, forms,
 * table and pagination under test are the real modules. Nothing internal is
 * mocked, so a wrong navigation target or a missing challenge id fails here.
 */
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no media-query API; the real sidebar asks for it on mount.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const state = vi.hoisted(() => ({
  auth: {
    user: null as { id: string } | null,
    loading: false,
    signOut: vi.fn(async () => undefined),
  },
  navigate: vi.fn(),
  pathname: "/platform",
  aal: { currentLevel: "aal1", nextLevel: "aal1" } as {
    currentLevel: string | null;
    nextLevel: string | null;
  },
  aalError: null as { message: string } | null,
  rpc: vi.fn(),
  rpcError: null as { message: string } | null,
  signIn: vi.fn(),
  getMfaStatus: vi.fn(),
  listFactors: vi.fn(),
  enroll: vi.fn(),
  unenroll: vi.fn(),
  challenge: vi.fn(),
  verify: vi.fn(),
  recoveryCodes: Array.from({ length: 10 }, (_, index) => `ABCD234${index}`),
  mfaScreenMounts: 0,
  audit: {
    table: "",
    filters: [] as Array<[string, unknown, unknown]>,
    range: [] as number[],
    result: { data: [] as unknown[], error: null as { message: string } | null, count: 0 },
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (options: Record<string, unknown>) => ({
      ...options,
      useSearch: () => ({}),
    }),
    Outlet: () => (
      <div data-testid="outlet">
        {state.pathname === "/platform/mfa" ? <MfaOutletProbe /> : null}
      </div>
    ),
    Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
    useNavigate: () => state.navigate,
    useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
      select({ location: { pathname: state.pathname } }),
  };
});

vi.mock("@/auth/AuthProvider", () => ({ useAuth: () => state.auth }));

// The MFA status is a network boundary: the layout asks the server whether the
// flag is on and whether a verified factor is left, and the answer decides if
// the second-factor screen still has something to do.
vi.mock("@/platform/platformMfaSettingsFns", () => ({
  getPlatformMfaStatus: () => state.getMfaStatus(),
}));

// The recovery-code server functions are a network boundary: the route only
// forwards them to the screen, and their answer is what the screen waits for.
vi.mock("@/platform/mfaRecoveryFns", () => ({
  redeemPlatformMfaRecoveryCode: vi.fn(async () => ({ ok: true as const })),
  regeneratePlatformMfaRecoveryCodes: vi.fn(async () => ({ codes: state.recoveryCodes })),
}));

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

vi.mock("@/integrations/supabase/client", () => {
  const auditBuilder = {
    select() {
      return auditBuilder;
    },
    eq(column: string, value: unknown) {
      state.audit.filters.push(["eq", column, value]);
      return auditBuilder;
    },
    like(column: string, value: unknown) {
      state.audit.filters.push(["like", column, value]);
      return auditBuilder;
    },
    order() {
      return auditBuilder;
    },
    async range(from: number, to: number) {
      state.audit.range = [from, to];
      return state.audit.result;
    },
  };

  return {
    supabase: {
      auth: {
        signOut: () => state.auth.signOut(),
        signInWithPassword: (args: unknown) => state.signIn(args),
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: state.aalError ? null : state.aal,
            error: state.aalError,
          }),
          listFactors: () => state.listFactors(),
          enroll: (args: unknown) => state.enroll(args),
          unenroll: (args: unknown) => state.unenroll(args),
          challenge: (args: unknown) => state.challenge(args),
          verify: (args: unknown) => state.verify(args),
        },
      },
      rpc: async (name: string, args: unknown) => ({
        data: state.rpcError ? null : await state.rpc(name, args),
        error: state.rpcError,
      }),
      from(table: string) {
        state.audit.table = table;
        return auditBuilder;
      },
    },
  };
});

const { ThemeProvider } = await import("@/components/ThemeProvider");
const { PlatformLayout } = await import("@/routes/platform");
const { PlatformLoginPage } = await import("@/routes/platform.login");
const { PlatformMfaPage } = await import("@/routes/platform.mfa");
const { PlatformAuditPage } = await import("@/routes/platform.audit");
const { AuditTable } = await import("@/components/platform/AuditTable");

let container: HTMLDivElement;
let root: Root;

/**
 * يعدّ مرات تركيب شاشة العامل الثاني داخل الـ Outlet.
 *
 * The probe stands in for the route content: a screen that mounts twice runs
 * its preparation twice, and two enrolments race on the same friendly name.
 */
function MfaOutletProbe() {
  useEffect(() => {
    state.mfaScreenMounts += 1;
  }, []);
  return <PlatformMfaPage />;
}

/** يركّب مكوّناً داخل حاوية jsdom نظيفة. */
function mount(ui: ReactNode): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<ThemeProvider>{ui}</ThemeProvider>));
}

/** يعيد رسم الشجرة نفسها بعد تغيّر حالة التوجيه. */
function rerender(ui: ReactNode): void {
  act(() => root.render(<ThemeProvider>{ui}</ThemeProvider>));
}

/** ينتظر انتهاء الوعود التي أطلقها المكوّن بعد التركيب أو التفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  });
}

/** يكتب قيمة في حقل React بالطريقة التي يلتقطها authoritative change event. */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** يقدّم النموذج ويانتظر معالج الإرسال. */
async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

/** يضغط زراً بمفتاح ترجمته المعروض في الاختبار. */
async function clickButton(text: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(text),
  );
  expect(button, `button ${text}`).toBeDefined();
  await act(async () => {
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
}

/** يضغط زراً داخل نافذة منشأة عبر portal. */
async function clickDialogButton(text: string): Promise<void> {
  const dialog = document.querySelector('[role="dialog"]');
  const button = [...(dialog?.querySelectorAll("button") ?? [])].find((node) =>
    node.textContent?.includes(text),
  );
  expect(button, `dialog button ${text}`).toBeDefined();
  await act(async () => {
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
}

/** يعيد صف تدقيق ثابتاً للعرض والاختبار. */
function auditRow() {
  return {
    id: "row-1",
    actor_id: "admin-1",
    company_id: "company-1",
    action: "company.create",
    entity: "company",
    entity_id: "company-1",
    before: null,
    after: { name: "Acme" },
    ip: null,
    request_id: null,
    created_at: "2026-11-27T10:00:00Z",
  };
}

/** يعيد قائمة عوامل فارغة بالشكل الذي يعيده Supabase. */
function noFactors() {
  return { data: { all: [], totp: [], phone: [], webauthn: [], recovery_code: [] }, error: null };
}

/** يعيد عاملاً TOTOP مؤكداً للاختبار. */
function verifiedFactor() {
  const factor = {
    id: "factor-1",
    factor_type: "totp",
    friendly_name: "Authenticator",
    status: "verified",
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
  };
  return {
    data: {
      all: [factor],
      totp: [factor],
      phone: [],
      webauthn: [],
      recovery_code: [],
    },
    error: null,
  };
}

beforeEach(() => {
  state.auth.user = null;
  state.auth.loading = false;
  state.auth.signOut.mockReset();
  state.auth.signOut.mockResolvedValue(undefined);
  state.navigate.mockReset();
  state.pathname = "/platform";
  state.aal = { currentLevel: "aal1", nextLevel: "aal1" };
  state.aalError = null;
  state.rpc.mockReset();
  state.rpc.mockResolvedValue(true);
  state.rpcError = null;
  state.signIn.mockReset();
  state.getMfaStatus.mockReset();
  state.getMfaStatus.mockResolvedValue({ enabled: false, hasVerifiedFactor: false });
  state.listFactors.mockReset();
  state.listFactors.mockResolvedValue(noFactors());
  state.enroll.mockReset();
  state.enroll.mockResolvedValue({
    data: {
      id: "factor-1",
      type: "totp",
      totp: { qr_code: "data:image/svg+xml,qr", secret: "BASE32SECRET", uri: "otpauth://x" },
    },
    error: null,
  });
  state.unenroll.mockReset();
  state.challenge.mockReset();
  state.verify.mockReset();
  state.mfaScreenMounts = 0;
  state.audit.filters = [];
  state.audit.range = [];
  state.audit.result = { data: [], error: null, count: 0 };
});

afterEach(() => {
  if (root) {
    act(() => root.unmount());
    container.remove();
  }
});

/** يملأ نموذج دخول المشرف العام ويرسله عبر معالج الإرسال الحقيقي. */
async function submitLogin(email: string, password: string): Promise<void> {
  mount(<PlatformLoginPage />);
  typeInto(container.querySelector<HTMLInputElement>("#platform-login-email")!, email);
  typeInto(container.querySelector<HTMLInputElement>("#platform-login-password")!, password);
  await submit(container.querySelector("form")!);
  await settle();
}

describe("platform sign-in", () => {
  it("shows one generic refusal for invalid credentials", async () => {
    state.signIn.mockResolvedValue({
      data: { session: null },
      error: { message: "invalid login credentials" },
    });

    await submitLogin("admin@ijary.app", "wrong-password");

    expect(container.textContent).toContain("platform.login.error.invalid");
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.auth.signOut).not.toHaveBeenCalled();
  });

  it("routes a password-only (aal1) admin requiring a second factor to /platform/mfa", async () => {
    state.signIn.mockResolvedValue({ data: { session: { user: { id: "admin-1" } } }, error: null });
    state.aal = { currentLevel: "aal1", nextLevel: "aal2" };
    state.rpc.mockResolvedValue(false);

    await submitLogin("admin@ijary.app", "correct-password");

    expect(state.rpc).toHaveBeenCalledWith("is_platform_admin", undefined);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform/mfa" });
    expect(state.auth.signOut).not.toHaveBeenCalled();
  });

  it.each([
    { label: "aal1 with MFA disabled (rpc returns true)", level: "aal1", expectRpc: true },
    { label: "aal2 session", level: "aal2", expectRpc: false },
  ])("routes an admin allowed straight in ($label) to /platform", async ({ level, expectRpc }) => {
    state.signIn.mockResolvedValue({ data: { session: { user: { id: "admin-1" } } }, error: null });
    state.aal = { currentLevel: level, nextLevel: level };
    state.rpc.mockResolvedValue(true);

    await submitLogin("admin@ijary.app", "correct-password");

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
    expect(state.auth.signOut).not.toHaveBeenCalled();
    expect(state.rpc.mock.calls).toEqual(expectRpc ? [["is_platform_admin", undefined]] : []);
  });

  it.each([
    { label: "assurance level lookup fails", setup: () => (state.aalError = { message: "err" }) },
    { label: "is_platform_admin rpc fails", setup: () => (state.rpcError = { message: "err" }) },
  ])("shows generic error without navigating when $label", async ({ setup }) => {
    state.signIn.mockResolvedValue({ data: { session: { user: { id: "admin-1" } } }, error: null });
    setup();

    await submitLogin("admin@ijary.app", "correct-password");

    expect(container.textContent).toContain("platform.login.error.generic");
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.auth.signOut).not.toHaveBeenCalled();
  });
});

describe("platform forgot password page", () => {
  it("opens without a session and is never redirected to sign-in", async () => {
    state.pathname = "/platform/forgot-password";

    mount(<PlatformLayout />);
    await settle();

    expect(container.querySelector("[data-testid=outlet]")).not.toBeNull();
    expect(state.navigate).not.toHaveBeenCalledWith({ to: "/platform/login" });
  });
});

describe("platform second factor", () => {
  it("renders the second-factor page instead of a loading screen", async () => {
    state.auth.user = { id: "admin-1" };
    state.pathname = "/platform/mfa";
    state.rpc.mockResolvedValueOnce(false);

    mount(<PlatformLayout />);
    await settle();

    expect(container.querySelector("[data-testid=outlet]")).not.toBeNull();
    expect(state.navigate).not.toHaveBeenCalledWith({ to: "/platform/mfa" });
  });

  it("redirects away from /platform/mfa when access is already ready", async () => {
    state.auth.user = { id: "admin-1" };
    state.pathname = "/platform/mfa";
    state.rpc.mockResolvedValueOnce(true);
    state.getMfaStatus.mockResolvedValueOnce({ enabled: false, hasVerifiedFactor: false });

    mount(<PlatformLayout />);
    await settle();

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
  });

  it("redirects away from /platform/mfa when a verified factor is still there", async () => {
    state.auth.user = { id: "admin-1" };
    state.pathname = "/platform/mfa";
    state.rpc.mockResolvedValueOnce(true);
    state.getMfaStatus.mockResolvedValueOnce({ enabled: true, hasVerifiedFactor: true });

    mount(<PlatformLayout />);
    await settle();

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
  });

  it("stays on /platform/mfa after a new code was requested, so the factor can be enrolled", async () => {
    // Regression: the redirect away from /platform/mfa used to fire on any
    // ready session, so "create a new code" deleted the factor and then sent
    // the admin to the panel without ever showing the QR code.
    state.auth.user = { id: "admin-1" };
    state.pathname = "/platform/mfa";
    state.rpc.mockResolvedValueOnce(true);
    // The flag is on and the old factor is gone: the screen owes the admin a
    // fresh QR code and recovery codes.
    state.getMfaStatus.mockResolvedValueOnce({ enabled: true, hasVerifiedFactor: false });

    mount(<PlatformLayout />);
    await settle();

    expect(state.navigate).not.toHaveBeenCalledWith({ to: "/platform" });
    expect(container.querySelector("[data-testid=outlet]")).not.toBeNull();
    // The screen stands alone: the panel's sidebar and header belong to an
    // aal2 session only, and an aal1 session has none.
    expect(container.querySelector('a[href="/platform/settings"]')).toBeNull();
    expect(container.querySelector("header")).toBeNull();
  });

  it("stays on /platform/mfa when the status check fails", async () => {
    // A failed read must not push the admin into the panel: the flag may be
    // on with no factor at all, and the screen is where that gets fixed.
    state.auth.user = { id: "admin-1" };
    state.pathname = "/platform/mfa";
    state.rpc.mockResolvedValueOnce(true);
    state.getMfaStatus.mockRejectedValueOnce(new Error("the server is unreachable"));

    mount(<PlatformLayout />);
    await settle();

    expect(state.navigate).not.toHaveBeenCalledWith({ to: "/platform" });
    expect(container.querySelector("[data-testid=outlet]")).not.toBeNull();
  });

  it("mounts the second-factor screen once on the way from ready to /platform/mfa", async () => {
    // Regression: the panel frame used to mount the outlet and the bare
    // screen mounted it again, so the screen enrolled two factors on the same
    // friendly name.
    state.auth.user = { id: "admin-1" };
    state.rpc.mockResolvedValue(true);
    state.getMfaStatus.mockResolvedValue({ enabled: true, hasVerifiedFactor: false });

    mount(<PlatformLayout />);
    await settle();

    expect(state.mfaScreenMounts).toBe(0);

    state.pathname = "/platform/mfa";
    rerender(<PlatformLayout />);
    await settle();

    expect(state.mfaScreenMounts).toBe(1);
  });

  it("enrols a TOTP factor when none is verified, then verifies the first code", async () => {
    state.auth.user = { id: "admin-1" };
    state.listFactors.mockResolvedValue(noFactors());
    state.enroll.mockResolvedValue({
      data: {
        id: "factor-1",
        type: "totp",
        totp: { qr_code: "data:image/svg+xml,qr", secret: "BASE32SECRET", uri: "otpauth://x" },
      },
      error: null,
    });
    state.challenge.mockResolvedValue({ data: { id: "challenge-1" }, error: null });
    state.verify.mockResolvedValue({ data: { session: {} }, error: null });

    mount(<PlatformMfaPage />);
    await settle();

    expect(state.enroll).toHaveBeenCalledWith({ factorType: "totp", friendlyName: "IJARY" });
    expect(container.textContent).toContain("BASE32SECRET");

    typeInto(container.querySelector<HTMLInputElement>("#platform-mfa-code")!, "123456");
    await submit(container.querySelector("form")!);
    await settle();

    expect(state.challenge).toHaveBeenCalledWith({ factorId: "factor-1" });
    expect(state.verify).toHaveBeenCalledWith({
      factorId: "factor-1",
      challengeId: "challenge-1",
      code: "123456",
    });
    // The panel waits for the recovery codes: they are the only way back in
    // if the phone is lost, and the server shows them exactly once.
    expect(state.navigate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      state.recoveryCodes[0],
    );

    await clickDialogButton("account.recoveryCodes.saved");

    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
  });

  it("challenges an existing verified factor without enrolling another", async () => {
    state.auth.user = { id: "admin-1" };
    state.listFactors.mockResolvedValue(verifiedFactor());
    state.challenge.mockResolvedValue({ data: { id: "challenge-2" }, error: null });
    state.verify.mockResolvedValue({ data: { session: {} }, error: null });

    mount(<PlatformMfaPage />);
    await settle();

    expect(state.enroll).not.toHaveBeenCalled();
    typeInto(container.querySelector<HTMLInputElement>("#platform-mfa-code")!, "654321");
    await submit(container.querySelector("form")!);
    await settle();

    expect(state.challenge).toHaveBeenCalledWith({ factorId: "factor-1" });
    expect(state.navigate).toHaveBeenCalledWith({ to: "/platform" });
  });

  it("rejects a code that is not six digits before calling Supabase", async () => {
    state.auth.user = { id: "admin-1" };
    state.listFactors.mockResolvedValue(verifiedFactor());

    mount(<PlatformMfaPage />);
    await settle();
    typeInto(container.querySelector<HTMLInputElement>("#platform-mfa-code")!, "abc");
    await submit(container.querySelector("form")!);
    await settle();

    expect(state.challenge).not.toHaveBeenCalled();
    expect(container.textContent).toContain("mfa.error.code");
  });
});

describe("platform audit screen", () => {
  it("renders real audit rows in a table", () => {
    mount(<AuditTable rows={[auditRow()]} loading={false} error={null} />);
    expect(container.textContent).toContain("company.create");
    expect(container.textContent).toContain("admin-1");
    expect(container.textContent).toContain("2026-11-27T10:00:00Z");
  });

  it("loads the first page on mount and the next page on demand", async () => {
    state.audit.result = { data: [auditRow()], error: null, count: 30 };
    mount(<PlatformAuditPage />);
    await settle();

    expect(state.audit.table).toBe("platform_audit_log");
    expect(state.audit.range).toEqual([0, 24]);
    expect(container.textContent).toContain("company.create");

    await clickButton("platform.audit.next");
    await settle();
    expect(state.audit.range).toEqual([25, 49]);
  });
});
