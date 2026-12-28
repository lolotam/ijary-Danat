import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { usePostHog } from "posthog-js/react";

import { supabase } from "@/integrations/supabase/client";
import { getPublicRequestCompanyId, signInWithIdentifier } from "@/fns/signInWithIdentifier";
import { loginIdentifierToEmail } from "./loginIdentity";

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  loading: boolean;
  signInWithPassword: (username: string, password: string) => Promise<{ error: string | null }>;
  confirmHostCompany: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** نتيجة مقارنة شركة الجلسة بشركة المضيف. */
type CompanyMembership = "match" | "mismatch" | "pending" | "unverifiable";

/**
 * يتحقق أن الجلسة المنشأة تابعة فعلاً لشركة المضيف الحالية.
 *
 * After authentication, `profile.company_id !== requestCompany.id` is handled
 * as "not signed in" (contracts/company-context.md §2), and the answer never
 * says the account exists elsewhere. The server enforces this on every server
 * function call; this is the browser half, so the shell never renders another
 * company's session — the direct sign-in fallback can authenticate one, since
 * GoTrue accounts span every company.
 *
 * When a user has a verified TOTP factor and is still at `aal1`, Postgres hides
 * all company rows (`current_company_id()` returns null until `aal2`), so the
 * profile read returns no row. Checking `getAuthenticatorAssuranceLevel()`
 * distinguishes `aal1` → `aal2` (`"pending"`, so the code screen can appear
 * and `useSecondFactorGate` can run `confirmHostCompany()` before opening the
 * shell) from a genuine missing/foreign profile (`"mismatch"`).
 *
 * A check that cannot run is not a mismatch (`"unverifiable"`): the fallback
 * exists so a resolver outage cannot lock everyone out, and refusing on an
 * outage would do exactly that. So `"pending"` and `"unverifiable"` keep the
 * session, while a definite mismatch — or a host with no company at all,
 * which `requireSupabaseAuth` also refuses — drops it.
 */
async function hostCompanyMembership(userId: string): Promise<CompanyMembership> {
  let requestCompanyId: string | null;
  try {
    requestCompanyId = await getPublicRequestCompanyId();
  } catch (error) {
    console.warn("[auth] host company unavailable; keeping the session", error);
    return "unverifiable";
  }
  if (!requestCompanyId) return "mismatch";

  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("company_id")
      .eq("id", userId)
      .maybeSingle();
    if (error) {
      console.warn("[auth] profile company unreadable; keeping the session", error.message);
      return "unverifiable";
    }
    if (data) {
      return data.company_id === requestCompanyId ? "match" : "mismatch";
    }
  } catch (error) {
    console.warn("[auth] profile company unreadable; keeping the session", error);
    return "unverifiable";
  }

  try {
    const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalError) {
      console.warn("[auth] MFA assurance level unreadable; dropping the session", aalError.message);
      return "mismatch";
    }
    if (aal?.currentLevel === "aal1" && aal?.nextLevel === "aal2") {
      return "pending";
    }
    return "mismatch";
  } catch (error) {
    console.warn("[auth] MFA assurance level unreadable; dropping the session", error);
    return "mismatch";
  }
}

/**
 * يقبل الجلسة بعد المصادقة: جلسة من شركة أخرى تُلغى وتُعاد كفشل دخول عادي،
 * وتُبقى الجلسات المعلّقة (`pending`) أو التي تعذّر التحقق منها (`unverifiable`).
 *
 * Same wording as a wrong password, so the form cannot be used as an oracle
 * for which accounts exist on which company's address.
 */
async function acceptSignedInSession(userId: string | null): Promise<{ error: string | null }> {
  if (!userId) {
    // GoTrue answers with a session whenever it reports no error; with none
    // there is nothing to verify, and the fallback's answer stands as before.
    return { error: null };
  }
  if ((await hostCompanyMembership(userId)) === "mismatch") {
    await supabase.auth.signOut();
    return { error: "Invalid login credentials" };
  }
  return { error: null };
}

/** ينهي الجلسة الحالية بمرجع ثابت حتى لا يعيد تحديث رموز الجلسة تشغيل حارس المنصة. */
async function signOut() {
  await supabase.auth.signOut();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const posthog = usePostHog();

  useEffect(() => {
    let mounted = true;

    // Register listener FIRST so we don't miss the initial session event.
    const { data: sub } = supabase.auth.onAuthStateChange((_event, next) => {
      if (!mounted) return;
      setSession(next);
    });

    supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      setSession(data.session);
      setLoading(false);
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  // The Supabase UUID is stable across email and profile changes. Identifying
  // here covers both a successful login and a restored session after refresh,
  // so every browser event and exception inherits the same distinct ID. The ID
  // goes alone: tenants are real people and PostHog is a third party, so no
  // email or name travels with it. Every sign-out (this tab, another tab, an
  // expired refresh token) arrives here as a null session, so this effect is
  // the single place the identity is dropped.
  //
  // PostHog's own persisted identity is compared, not a per-mount ref: a
  // session that expired while the tab was closed leaves the old user's ID in
  // PostHog's storage, and a fresh mount would otherwise keep attributing
  // events to them (or identify the next account on top of it). Waiting for
  // `loading` keeps the initial unresolved null from wiping a live identity.
  useEffect(() => {
    if (loading) return;
    const userId = session?.user.id ?? null;
    const identifiedId = posthog._isIdentified() ? posthog.get_distinct_id() : null;
    if (identifiedId === userId) return;

    if (identifiedId) posthog.reset();
    if (userId) posthog.identify(userId);
  }, [posthog, loading, session?.user.id]);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      user: session?.user ?? null,
      loading,
      /**
       * Accepts a username, an email address, or a mobile number.
       *
       * Resolution happens server-side because `profiles` is behind RLS and
       * unreadable to someone who has not signed in yet. The server function
       * takes the password in the same call, so an identifier alone can never
       * be exchanged for an account's email address.
       *
       * The direct client-side path is kept as a fallback rather than removed.
       * It is what every login uses today, and routing authentication through a
       * new server function introduces failure modes — a cold start, a network
       * blip — that must not be able to lock anyone out. If the resolver cannot
       * answer, behaviour is exactly what it was before.
       */
      async signInWithPassword(identifier, password) {
        try {
          const result = await signInWithIdentifier({ data: { identifier, password } });
          if (result.ok) {
            const { data, error } = await supabase.auth.setSession({
              access_token: result.accessToken,
              refresh_token: result.refreshToken,
            });
            if (error) return { error: error.message };
            return acceptSignedInSession(data?.session?.user?.id ?? null);
          }

          // The only non-ok result that must NOT fall through. Everything else keeps the
          // documented resilience: if the resolver cannot answer, the direct path below
          // still produces the real outcome. But a deactivated account that fell through
          // would authenticate against `<username>@users.local` and be let straight in,
          // which would make the whole check cosmetic.
          if (result.error === "ACCOUNT_DEACTIVATED") {
            return { error: "ACCOUNT_DEACTIVATED" };
          }
          // A suspended company's refusal must not fall through either: the
          // direct path would hand its staff a GoTrue session anyway.
          if (result.error === "COMPANY_SUSPENDED") {
            return { error: "COMPANY_SUSPENDED" };
          }
        } catch (error) {
          // Not surfaced: the fallback below produces the real outcome, and a
          // transport failure here is not something the person can act on.
          console.warn("[auth] identifier resolution unavailable; using direct sign-in", error);
        }

        const { data, error } = await supabase.auth.signInWithPassword({
          email: loginIdentifierToEmail(identifier),
          password,
        });
        if (error) return { error: error.message };
        return acceptSignedInSession(data?.session?.user?.id ?? null);
      },
      /**
       * يعيد التحقق من انتماء الجلسة لشركة المضيف بعد اجتياز العامل الثاني.
       *
       * At `aal1` → `aal2` Postgres hides `profiles` (`current_company_id()` is
       * null), so the session was kept until the code was entered. Re-checking
       * here at `aal2` stops a user of another company from seeing their data
       * inside this host's shell after using the direct sign-in fallback.
       */
      async confirmHostCompany() {
        const currentUserId = session?.user.id;
        if (!currentUserId) return false;
        if ((await hostCompanyMembership(currentUserId)) === "mismatch") {
          await supabase.auth.signOut();
          return false;
        }
        return true;
      },
      signOut,
    }),
    [session, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
