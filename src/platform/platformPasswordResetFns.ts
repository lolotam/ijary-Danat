import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseStatus } from "@tanstack/react-start/server";
import { z } from "zod";

import { getRequestHostResolution } from "@/company/requestCompany.server";
import { clientAddress } from "@/lib/clientAddress";
import { parseServerInput } from "@/lib/parseServerInput";
import {
  confirmPlatformResetCode,
  sendPlatformResetCode,
  startPlatformResetCode,
  type PlatformResetContext,
} from "@/platform/platformPasswordReset";

/**
 * دوال الخادم لاستعادة كلمة مرور مشرف المنصة برمز، على مضيف لوحة المنصة فقط.
 *
 * Off the super admin host every step answers the same "not found" a stale
 * request gets, like `redeemPlatformMfaRecoveryCode`, so a company host can
 * neither start nor probe a platform reset.
 */

const startSchema = z.object({ email: z.string().trim().email().max(320) });
const sendSchema = z.object({ requestId: z.string().uuid() });
const confirmSchema = z.object({
  requestId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/),
  newPassword: z.string().min(8).max(128),
});

/**
 * يخبر هل الطلب على مضيف لوحة مشرف المنصة.
 */
function onPlatformAdminHost(): boolean {
  return getRequestHostResolution()?.kind === "platform_admin";
}

/**
 * يبني سياق طلب المنصة من عنوان الزائر.
 */
function requestContext(): PlatformResetContext {
  return { clientIp: clientAddress(getRequest()) };
}

/**
 * يضبط حالة HTTP 429 عند تجاوز حدود المعدّل، ويعيد الرد كما هو.
 */
function withRateLimitStatus<T extends { ok: boolean; error?: string }>(result: T): T {
  if (!result.ok && result.error === "RESET_RATE_LIMITED") setResponseStatus(429);
  return result;
}

/** الخطوة الأولى لمشرف المنصة: البريد ← طلب ووجهة مخفية. */
export const startPlatformPasswordReset = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(startSchema, data))
  .handler(async ({ data }) => {
    if (!onPlatformAdminHost())
      return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };
    return withRateLimitStatus(await startPlatformResetCode(requestContext(), data));
  });

/** الخطوة الثانية لمشرف المنصة: إرسال الرمز إلى البريد. */
export const sendPlatformPasswordReset = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(sendSchema, data))
  .handler(async ({ data }) => {
    if (!onPlatformAdminHost())
      return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };
    return withRateLimitStatus(await sendPlatformResetCode(requestContext(), data));
  });

/** الخطوة الثالثة لمشرف المنصة: التحقق وتعيين كلمة المرور. */
export const confirmPlatformPasswordReset = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(confirmSchema, data))
  .handler(async ({ data }) => {
    if (!onPlatformAdminHost()) return { ok: false as const, error: "RESET_CODE_INVALID" as const };
    return confirmPlatformResetCode(requestContext(), data);
  });
