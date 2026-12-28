import { extractErrorMessage } from "@/lib/extractErrorMessage";

const SUPPORT_SESSION_FORBIDDEN = "SUPPORT_SESSION_FORBIDDEN";

/** يترجم رفض جلسة الدعم وحده كي يحتفظ كل موضع بمعالجته لبقية الأخطاء. */
export function supportSessionRefusalMessage(
  cause: unknown,
  t: (key: string) => string,
): string | undefined {
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  if (
    code === SUPPORT_SESSION_FORBIDDEN ||
    extractErrorMessage(cause) === SUPPORT_SESSION_FORBIDDEN
  ) {
    return t("supportSession.error.SUPPORT_SESSION_FORBIDDEN");
  }
  return undefined;
}
