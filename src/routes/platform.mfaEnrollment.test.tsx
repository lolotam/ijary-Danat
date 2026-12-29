/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AuthProvider } from "@/auth/AuthProvider";
import { ThemeProvider } from "@/components/ThemeProvider";
import { I18nProvider } from "@/i18n/provider";
import { PlatformLayout } from "@/routes/platform";
import { PlatformMfaPage } from "@/routes/platform.mfa";

const backend = vi.hoisted(() => ({
  session: null as Session | null,
  level: "aal1" as "aal1" | "aal2",
  hasVerifiedFactor: false,
  listener: null as ((event: AuthChangeEvent, session: Session | null) => void) | null,
  recovery: vi.fn<() => Promise<{ codes: string[] }>>(),
  pendingAccessCheck: null as ((name: string) => Promise<{ data: boolean; error: null }>) | null,
}));

vi.mock("@/integrations/supabase/client", () => {
  const factor = { id: "synthetic-factor", factor_type: "totp", status: "verified" };
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: backend.session }, error: null }),
        onAuthStateChange: (listener: NonNullable<typeof backend.listener>) => {
          backend.listener = listener;
          return { data: { subscription: { unsubscribe: () => (backend.listener = null) } } };
        },
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: {
              currentLevel: backend.level,
              nextLevel: backend.hasVerifiedFactor ? "aal2" : "aal1",
            },
            error: null,
          }),
          listFactors: async () => ({
            data: { all: backend.hasVerifiedFactor ? [factor] : [] },
            error: null,
          }),
          enroll: async () => ({
            data: { id: factor.id, totp: { secret: "SYNTHETIC", qr_code: "data:image/svg+xml," } },
            error: null,
          }),
          challenge: async () => ({ data: { id: "synthetic-challenge" }, error: null }),
          verify: async () => {
            backend.level = "aal2";
            backend.hasVerifiedFactor = true;
            backend.session = { ...backend.session!, access_token: "synthetic-aal2" };
            backend.listener!("MFA_CHALLENGE_VERIFIED", backend.session);
            return { data: backend.session, error: null };
          },
        },
      },
      rpc: async (name: string) =>
        backend.pendingAccessCheck?.(name) ?? { data: backend.level === "aal2", error: null },
    },
  };
});

vi.mock("@/platform/platformMfaSettingsFns", () => ({
  getPlatformMfaStatus: async () => ({
    enabled: true,
    hasVerifiedFactor: backend.hasVerifiedFactor,
  }),
}));

vi.mock("@/platform/mfaRecoveryFns", () => ({
  regeneratePlatformMfaRecoveryCodes: () => backend.recovery(),
  redeemPlatformMfaRecoveryCode: vi.fn(),
}));

vi.mock("@/fns/signInWithIdentifier", () => ({
  getPublicRequestCompanyId: vi.fn(),
  signInWithIdentifier: vi.fn(),
}));

vi.mock("posthog-js/react", () => {
  const analytics = { _isIdentified: () => false, identify: vi.fn() };
  return { usePostHog: () => analytics };
});

const syntheticCreationResult = "نتيجة إنشاء مؤقتة للاختبار";

/** يمثّل النتيجة أحادية العرض بحالة تُفقد إذا فُك تركيب محتوى اللوحة. */
function PlatformContents() {
  const [creationResult, setCreationResult] = useState<string | null>(null);
  return (
    <>
      <h1>لوحة الاختبار</h1>
      <button type="button" onClick={() => setCreationResult(syntheticCreationResult)}>
        إنشاء شركة للاختبار
      </button>
      {creationResult !== null && <output aria-label="نتيجة الإنشاء">{creationResult}</output>}
    </>
  );
}

/** يمثّل بيانات جلستين زمنيتين للمعرّف نفسه، دون توقيع صالح أو اتصال بخدمة المصادقة. */
function refreshedSessionToken(issuedAt: number) {
  const claims = {
    sub: "synthetic-admin",
    session_id: "7ed93cd0-9246-4ea6-825d-385b87c8bfd1",
    aal: "aal2",
    iat: issuedAt,
    exp: issuedAt + 3600,
  };
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fixture`;
}

/** يركّب مساري اللوحة وMFA بالحارس الحقيقي فوق موجّه ذاكرة لا يفتح أي اتصال. */
function memoryPlatformRouter(initialPath: "/platform" | "/platform/mfa") {
  const root = createRootRoute();
  const platform = createRoute({
    getParentRoute: () => root,
    path: "platform",
    component: PlatformLayout,
  });
  const mfa = createRoute({
    getParentRoute: () => platform,
    path: "mfa",
    component: PlatformMfaPage,
  });
  const index = createRoute({
    getParentRoute: () => platform,
    path: "/",
    component: PlatformContents,
  });
  return createRouter({
    routeTree: root.addChildren([platform.addChildren([index, mfa])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

/** يبدأ كل اختبار بجلسة مستقلة ويفك تركيب المزوّد والموجّه حتى عند فشل التأكيد. */
async function withPlatform(
  initialPath: Parameters<typeof memoryPlatformRouter>[0],
  level: typeof backend.level,
  verify: (
    container: HTMLDivElement,
    router: ReturnType<typeof memoryPlatformRouter>,
  ) => Promise<void>,
  accessToken = `synthetic-${level}`,
) {
  backend.level = level;
  backend.hasVerifiedFactor = level === "aal2";
  backend.session = {
    access_token: accessToken,
    refresh_token: "synthetic-refresh",
    expires_in: 3600,
    token_type: "bearer",
    user: {
      id: "synthetic-admin",
      aud: "authenticated",
      created_at: "2026-01-01",
      app_metadata: {},
      user_metadata: {},
    },
  };

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const router = memoryPlatformRouter(initialPath);
  try {
    await router.load();
    await act(async () => {
      root.render(
        <I18nProvider>
          <ThemeProvider>
            <AuthProvider>
              <RouterProvider router={router} />
            </AuthProvider>
          </ThemeProvider>
        </I18nProvider>,
      );
    });
    await verify(container, router);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
}

it("يبقي رموز استعادة المشرف على شاشة MFA بعد تحديث الجلسة حتى يؤكد حفظها", async () => {
  const codes = Array.from({ length: 10 }, (_, index) => `TEST-ONLY-${index}`);
  let deliverRecovery!: (value: { codes: string[] }) => void;
  backend.recovery.mockReturnValue(new Promise((resolve) => (deliverRecovery = resolve)));
  await withPlatform("/platform/mfa", "aal1", async (container, router) => {
    const input = container.querySelector<HTMLInputElement>("#platform-mfa-code");
    expect(input, "يجب أن يطلب الحارس رمز العامل عند aal1").not.toBeNull();
    expect(container.textContent).not.toContain("لوحة الاختبار");

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "123456",
      );
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => deliverRecovery({ codes }));

    const dialog = document.querySelector('[role="dialog"]');
    expect({
      path: router.state.location.pathname,
      recoveryItems: dialog?.querySelectorAll("li").length ?? 0,
    }).toEqual({ path: "/platform/mfa", recoveryItems: 10 });
    expect(container.textContent).not.toContain("لوحة الاختبار");
    const confirmation = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent === "حفظت الرموز",
    );
    expect(confirmation).toBeDefined();
    await act(async () => confirmation!.click());
    expect(router.state.location.pathname).toMatch(/^\/platform\/?$/);
    expect(container.textContent).toContain("لوحة الاختبار");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

it("يخفي لوحة المشرف المفتوحة ويعيد طلب MFA عند هبوط جلسة المشرف نفسه إلى aal1", async () => {
  await withPlatform("/platform", "aal2", async (container, router) => {
    expect(container.textContent).toContain("لوحة الاختبار");
    expect(container.querySelector("#platform-mfa-code")).toBeNull();

    await act(async () => {
      backend.level = "aal1";
      backend.session = { ...backend.session!, access_token: "synthetic-replacement-aal1" };
      backend.listener!("SIGNED_IN", backend.session);
    });

    expect({
      path: router.state.location.pathname,
      panelVisible: container.textContent?.includes("لوحة الاختبار"),
      promptsForMfa: container.querySelector("#platform-mfa-code") !== null,
    }).toEqual({ path: "/platform/mfa", panelVisible: false, promptsForMfa: true });
  });
});

/** يفحص الرؤية عبر الأسلاف لأن Activity قد يخفيها مع إبقاء العنصر في DOM. */
function isVisible(element: Element | null): boolean {
  if (!element?.isConnected) return false;
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    const { display, visibility, opacity } = window.getComputedStyle(ancestor);
    if (
      display === "none" ||
      visibility === "hidden" ||
      visibility === "collapse" ||
      opacity === "0"
    ) {
      return false;
    }
  }
  return true;
}

it("يخفي نتيجة الإنشاء أثناء إعادة التحقق من جلسة aal2 ثم يعرضها مجددًا دون فقدها", async () => {
  const issuedAt = Math.floor(Date.now() / 1000);
  await withPlatform(
    "/platform",
    "aal2",
    async (container, router) => {
      const create = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "إنشاء شركة للاختبار",
      );
      expect(create).toBeDefined();
      act(() => create!.click());
      const outputSelector = 'output[aria-label="نتيجة الإنشاء"]';
      const loadingSelector = '[role="status"][aria-label="جارٍ التحقق من صلاحية المشرف العام…"]';
      expect(container.querySelector(outputSelector)?.textContent).toBe(syntheticCreationResult);
      expect(isVisible(container.querySelector(outputSelector))).toBe(true);

      let allowAccess!: (value: { data: boolean; error: null }) => void;
      const response = new Promise<{ data: boolean; error: null }>((resolve) => {
        allowAccess = resolve;
      });
      const recheck = vi.fn(() => response);
      backend.pendingAccessCheck = recheck;
      try {
        await act(async () => {
          backend.session = {
            ...backend.session!,
            access_token: refreshedSessionToken(issuedAt + 1),
            refresh_token: "synthetic-rotated-refresh",
          };
          backend.listener!("TOKEN_REFRESHED", backend.session);
        });
        expect(recheck).toHaveBeenCalledWith("is_platform_admin");
        expect(isVisible(container.querySelector(loadingSelector))).toBe(true);
        expect(isVisible(container.querySelector(outputSelector))).toBe(false);

        await act(async () => allowAccess({ data: true, error: null }));
        const result = container.querySelector(outputSelector);
        expect(router.state.location.pathname).toBe("/platform");
        expect(isVisible(container.querySelector(loadingSelector))).toBe(false);
        expect(isVisible(result)).toBe(true);
        expect(result?.textContent).toBe(syntheticCreationResult);
      } finally {
        backend.pendingAccessCheck = null;
      }
    },
    refreshedSessionToken(issuedAt),
  );
});
