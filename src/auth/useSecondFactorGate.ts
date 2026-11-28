import { useEffect, useRef, useState } from "react";

import { useAuth } from "@/auth/AuthProvider";
import { currentSecondFactorGate, type SecondFactorGate } from "@/auth/mfa";

/** حالة البوابة كما يراها الغلاف: قيد الفحص أو القرار. */
export type SecondFactorGateState = "checking" | SecondFactorGate;

/**
 * يحسم هل تحتاج جلسة لوحة الشركة أو بوابة المستأجر إلى رمز العامل الثاني،
 * ويتأكد من انتماء الجلسة لشركة المضيف عند وجود عامل مؤكَّد قبل فتح الغلاف.
 *
 * Re-evaluated whenever the access token changes: a successful challenge
 * replaces the token with an `aal2` one, so the gate opens by itself without
 * the challenge screen having to know who is waiting behind it. Only a new
 * identity shows "checking" again; a token refresh keeps the current answer
 * on screen instead of flashing the loader.
 *
 * For an account with a verified factor (`nextLevel === "aal2"`), host
 * company membership could not be checked at sign-in because `profiles` is
 * hidden at `aal1`. Confirming it here BEFORE returning `"pass"` prevents the
 * shell and `<Outlet/>` from mounting and firing PostgREST queries against the
 * user's own company while the sign-out check is still in flight. Once
 * confirmed for a `userId`, token refreshes skip re-checking.
 *
 * A level that cannot be read fails closed: the challenge screen then shows
 * its own error and a sign-out button rather than opening the panel.
 */
export function useSecondFactorGate(): SecondFactorGateState {
  const { session, confirmHostCompany } = useAuth();
  const userId = session?.user.id;
  const accessToken = session?.access_token;
  const [state, setState] = useState<{ userId?: string; gate: SecondFactorGateState }>({
    gate: "checking",
  });
  const confirmedUserIdRef = useRef<string | null>(null);
  const confirmHostCompanyRef = useRef(confirmHostCompany);
  confirmHostCompanyRef.current = confirmHostCompany;

  useEffect(() => {
    if (!userId) {
      confirmedUserIdRef.current = null;
      return;
    }
    const currentUserId = userId;
    let active = true;

    /** يقيّم مستوى التحقق ويتحقق من شركة المضيف قبل فتح البوابة. */
    async function evaluate() {
      const { gate, hasVerifiedFactor } = await currentSecondFactorGate();
      if (!active) return;

      if (gate === "pass" && hasVerifiedFactor && confirmedUserIdRef.current !== currentUserId) {
        const belongsToHost = await confirmHostCompanyRef.current();
        if (!active) return;
        if (!belongsToHost) {
          setState({ userId: currentUserId, gate: "checking" });
          return;
        }
        confirmedUserIdRef.current = currentUserId;
      }

      setState({ userId: currentUserId, gate });
    }

    evaluate().catch((error: unknown) => {
      console.warn("[mfa] assurance level unavailable", error);
      if (active) setState({ userId: currentUserId, gate: "challenge" });
    });

    return () => {
      active = false;
    };
  }, [userId, accessToken]);

  return state.userId === userId ? state.gate : "checking";
}
