import { useEffect, useState } from "react";

import { useAuth } from "@/auth/AuthProvider";
import { currentSecondFactorGate, type SecondFactorGate } from "@/auth/mfa";

/** حالة البوابة كما يراها الغلاف: قيد الفحص أو القرار. */
export type SecondFactorGateState = "checking" | SecondFactorGate;

/**
 * يحسم هل تحتاج جلسة لوحة الشركة أو بوابة المستأجر إلى رمز العامل الثاني.
 *
 * Re-evaluated whenever the access token changes: a successful challenge
 * replaces the token with an `aal2` one, so the gate opens by itself without
 * the challenge screen having to know who is waiting behind it. Only a new
 * identity shows "checking" again; a token refresh keeps the current answer
 * on screen instead of flashing the loader.
 *
 * A level that cannot be read fails closed: the challenge screen then shows
 * its own error and a sign-out button rather than opening the panel.
 */
export function useSecondFactorGate(): SecondFactorGateState {
  const { session } = useAuth();
  const userId = session?.user.id;
  const accessToken = session?.access_token;
  const [state, setState] = useState<{ userId?: string; gate: SecondFactorGateState }>({
    gate: "checking",
  });

  useEffect(() => {
    if (!userId) return;
    let active = true;
    currentSecondFactorGate()
      .then((gate) => {
        if (active) setState({ userId, gate });
      })
      .catch((error: unknown) => {
        console.warn("[mfa] assurance level unavailable", error);
        if (active) setState({ userId, gate: "challenge" });
      });
    return () => {
      active = false;
    };
  }, [userId, accessToken]);

  return state.userId === userId ? state.gate : "checking";
}
