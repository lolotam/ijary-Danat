import { createFileRoute, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Activity, useEffect, useMemo, useState } from "react";

import { useAuth } from "@/auth/AuthProvider";
import { AccountMenu } from "@/components/account/AccountMenu";
import { PlatformSidebar } from "@/components/platform/PlatformSidebar";
import { BrandLogo } from "@/components/BrandLogo";
import { Button } from "@/components/ui/button";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useI18n } from "@/i18n/provider";
import { supabase } from "@/integrations/supabase/client";
import { getPlatformMfaStatus, type PlatformMfaStatus } from "@/platform/platformMfaSettingsFns";

/** حالة بوابة لوحة المشرف العام قبل عرض أي بيانات. */
export type PlatformAccess = "loading" | "login" | "mfa" | "ready" | "denied";

/** نوع المسار داخل لوحة المنصة. */
export type PlatformRouteKind = "login" | "mfa" | "panel";

/** نطاق قرار الوصول، ويتغيّر مرجعه عند كل تحديث لجلسة اللوحة. */
interface PlatformGateScope {
  route: PlatformRouteKind;
  userId: string | undefined;
  aal2SessionId: string | null;
}

/** قرار البوابة مقروناً بالنطاق الذي حُسم لأجله. */
interface PlatformGate {
  scope: PlatformGateScope;
  verifiedAal2SessionId?: string | null;
  /** حالة الوصول المحسومة. */
  access: PlatformAccess;
  /** هل تُعرض خطوة العامل الثاني بلا إطار اللوحة. */
  showMfaStep: boolean;
}

/** المدخلات المطلوبة لحسم بوابة المنصة. */
export interface PlatformAccessInput {
  loading: boolean;
  hasUser: boolean;
  aal2: boolean;
  isAdmin: boolean;
}

/**
 * يحسم حالة بوابة لوحة المشرف العام من الجلسة ونتيجة `is_platform_admin()`.
 *
 * `is_platform_admin()` returns true when the caller has an active row AND
 * either carries `aal2` or has `mfa_enabled = false`. When the RPC returns
 * false, an `aal2` session means the user is not an active platform admin
 * (`denied`), whereas an `aal1` session still needs the second factor (`mfa`).
 */
export function resolvePlatformAccess(input: PlatformAccessInput): PlatformAccess {
  if (input.loading) return "loading";
  if (!input.hasUser) return "login";
  if (input.isAdmin) return "ready";
  if (input.aal2) return "denied";
  return "mfa";
}

/**
 * يقرّر ما إذا كان على المشرف تسجيل عامل جديد على شاشة العامل الثاني.
 *
 * The flag is the only source of truth here: `is_platform_admin()` answers true
 * for an `aal2` session whether the flag is on or off, so the client cannot
 * tell "the factor was just deleted for a fresh code" from "two-step
 * verification is off". The server reads both facts in one call.
 */
function needsMfaEnrolment(status: PlatformMfaStatus): boolean {
  return status.enabled && !status.hasVerifiedFactor;
}

/**
 * يقرأ حالة التحقق بخطوتين من الخادم، ويعيد null إذا تعذّرت القراءة.
 *
 * A failed read keeps the admin on the second-factor screen: leaving it on a
 * guess could strand the account with the flag on and no factor at all.
 */
async function readMfaStatus(): Promise<PlatformMfaStatus | null> {
  try {
    return await getPlatformMfaStatus();
  } catch {
    return null;
  }
}

/** يقرأ معرّف جلسة aal2 للاحتفاظ بالحالة المخفية فقط؛ لا تثبت هذه الادعاءات صلاحية العرض. */
function readAal2SessionId(accessToken: string | undefined, userId: string | undefined) {
  const payload = accessToken?.split(".")[1];
  if (!payload || !userId) return null;
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as {
      sub?: unknown;
      session_id?: unknown;
      aal?: unknown;
    };
    return claims.sub === userId && claims.aal === "aal2" && typeof claims.session_id === "string"
      ? claims.session_id || null
      : null;
  } catch {
    return null;
  }
}

/** يحتفظ بحالة اللوحة المخفية فقط عند تطابق الحساب ومعرّف الجلسة السابقة ومستواها. */
function canRetainPanel(gate: PlatformGate | null, scope: PlatformGateScope) {
  return (
    scope.route === "panel" &&
    gate?.access === "ready" &&
    gate.scope.userId === scope.userId &&
    scope.aal2SessionId !== null &&
    gate.verifiedAal2SessionId === scope.aal2SessionId
  );
}

/** صفحات المنصة التي تُعرض بلا جلسة: تسجيل الدخول واستعادة كلمة المرور. */
const ANONYMOUS_PLATFORM_PAGES = new Set(["/platform/login", "/platform/forgot-password"]);

export const Route = createFileRoute("/platform")({
  ssr: false,
  component: PlatformLayout,
});

/**
 * غلاف لوحة المشرف العام: يمنع عرض أي بيانات قبل تأكيد `is_platform_admin()`.
 *
 * The server's host middleware already returns 404 for `/platform/*` outside
 * the admin host. This guard is the session half: `is_platform_admin()` must
 * answer true for the browser JWT (requiring `aal2` unless the admin turned
 * two-step verification off).
 */
export function PlatformLayout() {
  const { session, user, loading, signOut } = useAuth();
  const { t, dir, toggle } = useI18n();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [gate, setGate] = useState<PlatformGate | null>(null);
  const [failed, setFailed] = useState(false);
  const userId = user?.id;

  // The forgot-password page is reached without a session, exactly like the
  // sign-in form, so it gets the same anonymous outlet (D15).
  const isSignInPage = ANONYMOUS_PLATFORM_PAGES.has(pathname);
  const isMfaPage = pathname === "/platform/mfa";
  const routeKind: PlatformRouteKind = isSignInPage ? "login" : isMfaPage ? "mfa" : "panel";

  // قد تتغير درجة التحقق للحساب نفسه. أما شاشة MFA فتبقى مركّبة لتعرض
  // رموز الاسترداد عند تحديث الجلسة بعد التحقق، إلى أن يُقرّ المشرف بحفظها.
  const panelSession = routeKind === "panel" ? session : null;
  const scope = useMemo<PlatformGateScope>(
    () => ({
      route: routeKind,
      userId,
      aal2SessionId: readAal2SessionId(panelSession?.access_token, userId),
    }),
    [routeKind, userId, panelSession],
  );
  const settled = !loading && gate?.scope === scope;
  const access: PlatformAccess = settled ? gate.access : "loading";
  const showMfaStep = settled && gate.showMfaStep;

  useEffect(() => {
    if (loading) {
      setGate(null);
      return;
    }
    if (!userId) {
      setGate({ scope, access: "login", showMfaStep: false });
      if (!isSignInPage) void navigate({ to: "/platform/login" });
      return;
    }
    if (isSignInPage) {
      void navigate({ to: "/platform" });
      return;
    }

    // تبقى اللوحة المطابقة مخفية حتى ينجح التحقق مجدداً؛ وتنتظر شاشة MFA حسم البوابة قبل بدء التسجيل.
    setGate((previous) => (canRetainPanel(previous, scope) ? previous : null));

    let active = true;

    /**
     * يتحقق من ادعاء العامل الثاني وصف المشرف العام في الطلب الحالي.
     */
    async function checkAccess() {
      try {
        const [{ data: level, error: levelError }, { data: isAdmin, error: adminError }] =
          await Promise.all([
            supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
            supabase.rpc("is_platform_admin"),
          ]);
        if (!active) return;
        if (levelError || adminError) {
          setFailed(true);
          setGate({ scope, access: "denied", showMfaStep: false });
          return;
        }

        const aal2 = level?.currentLevel === "aal2";
        const next = resolvePlatformAccess({
          loading: false,
          hasUser: true,
          aal2,
          isAdmin: isAdmin === true,
        });

        if (next === "ready" && isMfaPage) {
          // The MFA screen is only worth leaving when there is nothing left to
          // do there: the flag is off, or a verified factor is still there.
          // After "create a new code" the factor is gone and the flag is on, so
          // the screen stays and enrols the fresh one.
          const status = await readMfaStatus();
          if (!active) return;
          if (status && !needsMfaEnrolment(status)) {
            setGate({ scope, access: "ready", showMfaStep: false });
            void navigate({ to: "/platform" });
            return;
          }
          setGate({ scope, access: "ready", showMfaStep: true });
          return;
        }

        setGate({
          scope,
          verifiedAal2SessionId: aal2 ? scope.aal2SessionId : null,
          access: next,
          showMfaStep: next === "mfa" && isMfaPage,
        });

        if (next === "denied") {
          await signOut();
          if (active) void navigate({ to: "/platform/login" });
        } else if (next === "mfa" && !isMfaPage) {
          void navigate({ to: "/platform/mfa" });
        }
      } catch (error) {
        if (!active) return;
        console.warn("[platform] access check failed", error);
        setFailed(true);
        setGate({ scope, access: "denied", showMfaStep: false });
      }
    }

    void checkAccess();
    return () => {
      active = false;
    };
  }, [isMfaPage, isSignInPage, loading, navigate, scope, signOut, userId]);

  // The sign-in form must render even with no session; the guard above would
  // otherwise redirect to itself forever.
  if (isSignInPage) {
    return <Outlet />;
  }

  if (access === "denied" || access === "login") {
    return (
      <div dir={dir} className="grid min-h-dvh place-items-center bg-background px-6">
        <div className="w-full max-w-sm space-y-4 text-center">
          <p className="text-sm text-destructive" role="alert">
            {failed ? t("platform.error") : t("platform.login.error.forbidden")}
          </p>
          <Button
            variant="outline"
            onClick={async () => {
              await signOut();
              void navigate({ to: "/platform/login" });
            }}
          >
            {t("platform.login.submit")}
          </Button>
        </div>
      </div>
    );
  }

  // The second-factor step renders bare: the panel's sidebar and header
  // belong to an aal2 session only. It also waits for the gate to settle,
  // so it never mounts twice on the way in.
  if (isMfaPage) {
    if (!showMfaStep) {
      return (
        <div
          dir={dir}
          className="grid min-h-dvh place-items-center bg-background px-6"
          role="status"
          aria-label={t("platform.loading")}
        >
          <p className="max-w-sm text-center text-sm text-muted-foreground">
            {t("platform.loading")}
          </p>
        </div>
      );
    }
    return <Outlet />;
  }

  const panelPending = access !== "ready";
  const panelLoader = panelPending ? (
    <div
      dir={dir}
      className="grid min-h-dvh place-items-center bg-background px-6"
      role="status"
      aria-label={t("platform.loading")}
    >
      <p className="max-w-sm text-center text-sm text-muted-foreground">{t("platform.loading")}</p>
    </div>
  ) : null;

  if (panelPending && (loading || !canRetainPanel(gate, scope))) return panelLoader;

  const panel = (
    <SidebarProvider>
      <div dir={dir} className="flex min-h-screen w-full bg-background">
        <PlatformSidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex min-h-16 items-center justify-between gap-2 border-b border-border/70 bg-background/90 px-3 shadow-[0_1px_0_rgb(116_88_23_/_0.06)] backdrop-blur-xl pt-[env(safe-area-inset-top)] sm:px-5">
            <div className="flex min-w-0 items-center gap-2">
              <SidebarTrigger className="shrink-0 pointer-coarse:size-11" />
              <BrandLogo name={t("platform.title")} className="hidden sm:flex" />
            </div>
            <div className="flex items-center gap-2">
              <ThemeToggle />
              <button
                type="button"
                onClick={toggle}
                className="min-h-10 shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors hover:border-accent hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t("platform.language")}
              </button>
              <AccountMenu
                name={user?.email ?? ""}
                roleLabel={t("account.role.superAdmin")}
                accountPath="/platform/account"
                onSignOut={async () => {
                  await signOut();
                  void navigate({ to: "/platform/login" });
                }}
              />
            </div>
          </header>
          <main id="main-content" className="flex-1 bg-muted/20 p-4 sm:p-6 lg:p-8">
            <Outlet />
          </main>
        </div>
      </div>
    </SidebarProvider>
  );

  // إذا هبط المستوى أثناء التحقق، تُطرح الحالة حتى لو سمح الخادم بلوحة جديدة بلا MFA.
  return (
    <>
      {panelLoader}
      <Activity
        key={gate?.verifiedAal2SessionId ?? undefined}
        mode={panelPending ? "hidden" : "visible"}
      >
        {panel}
      </Activity>
    </>
  );
}
