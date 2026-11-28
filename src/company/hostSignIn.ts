import { createServerFn } from "@tanstack/react-start";

import { getRequestHostResolution } from "@/company/requestCompany.server";
import type { HostKind } from "@/company/requestCompany.server";

/** صفحة الدخول التي يخدمها مضيف الطلب لموظفيه. */
export type HostSignInPath = "/auth" | "/platform/login" | "/";

/**
 * يحدد صفحة دخول الموظفين التي يخدمها نوع المضيف.
 *
 * `/auth` is a company page and the host gate refuses it on the platform
 * hosts, so a "sign in" link there would land on a 404. The super admin host
 * signs in at `/platform/login`; the platform root has no sign-in of its own,
 * only the company address entry on its home page.
 */
export function signInPathForHost(kind: HostKind): HostSignInPath {
  if (kind === "platform_admin") return "/platform/login";
  if (kind === "platform_root") return "/";
  return "/auth";
}

/**
 * يعيد صفحة دخول الموظفين لمضيف الطلب الحالي.
 *
 * Public on purpose: it only names a page of the host already in the address
 * bar.
 */
export const getHostSignInPath = createServerFn({ method: "GET" }).handler(
  async (): Promise<HostSignInPath> =>
    signInPathForHost(getRequestHostResolution()?.kind ?? "unknown"),
);
