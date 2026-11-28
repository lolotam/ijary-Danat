/**
 * @vitest-environment jsdom
 *
 * يختبر بوابة العامل الثاني مع فحص شركة المضيف قبل السماح بفتح الغلاف.
 *
 * Mocks only the system boundaries (`@/integrations/supabase/client` and
 * `useAuth` from `@/auth/AuthProvider`) so the real `currentSecondFactorGate`
 * and `resolveSecondFactorGate` logic run under test.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assuranceLevel: vi.fn(),
  getSession: vi.fn(),
  confirmHostCompany: vi.fn(),
  authState: {
    session: null as null | { user: { id: string }; access_token: string },
  },
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: () => mocks.getSession(),
      mfa: {
        getAuthenticatorAssuranceLevel: () => mocks.assuranceLevel(),
      },
    },
  },
}));

vi.mock("@/auth/AuthProvider", () => ({
  useAuth: () => ({
    session: mocks.authState.session,
    confirmHostCompany: () => mocks.confirmHostCompany(),
  }),
}));

import { useSecondFactorGate } from "@/auth/useSecondFactorGate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** يعرض نتيجة البوابة في عقدة نصية بسيطة لقراءتها بعد كل تحديث. */
function GateHarness() {
  const gate = useSecondFactorGate();
  return <output data-testid="gate">{gate}</output>;
}

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

/** يركّب مكوّن الاختبار داخل جذر React حي ويعيد المرجع لإعادة التصيير. */
function mountGate() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<GateHarness />);
  });
  roots.push({ root, container });
  return { root, container };
}

/** يقرأ القيمة الحالية للبوابة من DOM. */
function readGate(container: HTMLDivElement): string | null {
  return container.querySelector('[data-testid="gate"]')?.textContent ?? null;
}

/** يصرّف الوعود المعلّقة داخل `act` حتى تستقر تحديثات الحالة. */
async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** يبني رمز جلسة يحمل دعوى جلسة دعم، كما يقرأها GoTrue من `getSession`. */
function supportSessionJwt(): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "HS256" })}.${encode({ impersonation_session: "imp-1", aal: "aal1" })}.signature`;
}

/** ينشئ وعداً قابلاً للحل من الخارج لاختبار الحالة أثناء الانتظار. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.assuranceLevel.mockReset().mockResolvedValue({
    data: { currentLevel: "aal1", nextLevel: "aal1" },
    error: null,
  });
  mocks.getSession.mockReset().mockResolvedValue({ data: { session: null } });
  mocks.confirmHostCompany.mockReset().mockResolvedValue(true);
  mocks.authState.session = { user: { id: "user-a" }, access_token: "token-1" };
});

afterEach(() => {
  while (roots.length) {
    const { root, container } = roots.pop()!;
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  vi.restoreAllMocks();
});

describe("useSecondFactorGate", () => {
  test("stays checking while confirmHostCompany is pending at aal2 and passes once it resolves true", async () => {
    const check = deferred<boolean>();
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal2", nextLevel: "aal2" },
      error: null,
    });
    mocks.confirmHostCompany.mockReturnValue(check.promise);

    const { container } = mountGate();
    await flushMicrotasks();

    expect(mocks.confirmHostCompany).toHaveBeenCalledTimes(1);
    expect(readGate(container)).toBe("checking");

    check.resolve(true);
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
  });

  test("never passes when confirmHostCompany resolves false at aal2", async () => {
    const check = deferred<boolean>();
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal2", nextLevel: "aal2" },
      error: null,
    });
    mocks.confirmHostCompany.mockReturnValue(check.promise);

    const { container } = mountGate();
    await flushMicrotasks();
    expect(readGate(container)).toBe("checking");

    check.resolve(false);
    await flushMicrotasks();

    expect(readGate(container)).toBe("checking");
  });

  test("passes without calling confirmHostCompany when the account has no verified factor", async () => {
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal1", nextLevel: "aal1" },
      error: null,
    });

    const { container } = mountGate();
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
    expect(mocks.confirmHostCompany).not.toHaveBeenCalled();
  });

  test("does not re-run confirmHostCompany on token refresh for the same confirmed user", async () => {
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal2", nextLevel: "aal2" },
      error: null,
    });

    const { root, container } = mountGate();
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
    expect(mocks.confirmHostCompany).toHaveBeenCalledTimes(1);

    mocks.authState.session = { user: { id: "user-a" }, access_token: "token-refreshed" };
    act(() => {
      root.render(<GateHarness />);
    });
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
    expect(mocks.confirmHostCompany).toHaveBeenCalledTimes(1);
  });

  test("challenges at aal1 without calling confirmHostCompany, then checks host company once elevated to aal2", async () => {
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal1", nextLevel: "aal2" },
      error: null,
    });

    const { root, container } = mountGate();
    await flushMicrotasks();

    expect(readGate(container)).toBe("challenge");
    expect(mocks.confirmHostCompany).not.toHaveBeenCalled();

    const check = deferred<boolean>();
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal2", nextLevel: "aal2" },
      error: null,
    });
    mocks.confirmHostCompany.mockReturnValue(check.promise);
    mocks.authState.session = { user: { id: "user-a" }, access_token: "token-aal2" };
    act(() => {
      root.render(<GateHarness />);
    });
    await flushMicrotasks();

    expect(mocks.confirmHostCompany).toHaveBeenCalledTimes(1);
    expect(readGate(container)).toBe("challenge");

    check.resolve(true);
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
  });

  test("confirms the host company for a support token with a verified factor", async () => {
    const check = deferred<boolean>();
    mocks.assuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal1", nextLevel: "aal2" },
      error: null,
    });
    mocks.getSession.mockResolvedValue({
      data: { session: { user: { id: "user-a" }, access_token: supportSessionJwt() } },
    });
    mocks.confirmHostCompany.mockReturnValue(check.promise);

    const { container } = mountGate();
    await flushMicrotasks();

    // The token is minted at `aal1` on purpose, but the account still owns a
    // verified factor, so the host company has to be confirmed before the
    // panel opens.
    expect(mocks.confirmHostCompany).toHaveBeenCalledTimes(1);
    expect(readGate(container)).toBe("checking");

    check.resolve(true);
    await flushMicrotasks();

    expect(readGate(container)).toBe("pass");
  });

  test("falls back to challenge when currentSecondFactorGate rejects", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.assuranceLevel.mockRejectedValue(new Error("assurance unavailable"));

    const { container } = mountGate();
    await flushMicrotasks();

    expect(readGate(container)).toBe("challenge");
  });
});
