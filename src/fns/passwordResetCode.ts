import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseStatus } from "@tanstack/react-start/server";
import { z } from "zod";

import { requireRequestCompany } from "@/company/requestCompany.server";
import {
  confirmResetCode,
  sendResetCode,
  startResetCode,
  type ResetCodeContext,
} from "@/fns/passwordResetCode.server";
import { clientAddress } from "@/lib/clientAddress";
import { parseServerInput } from "@/lib/parseServerInput";

/**
 * دوال الخادم لاستعادة كلمة المرور برمز لموظفي الشركة ومستأجريها (spec B2).
 *
 * Thin wrappers: they validate the input, read the host company and the
 * client address once, and map the rate limit to HTTP 429 (B5). The rules
 * live in `passwordResetCode.server.ts`.
 */

const startSchema = z.object({
  identifier: z.string().trim().min(1).max(320),
  audience: z.enum(["staff", "renter"]),
});
const sendSchema = z.object({
  requestId: z.string().uuid(),
  channel: z.enum(["email", "whatsapp"]),
});
const confirmSchema = z.object({
  requestId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/),
  newPassword: z.string().min(8).max(128),
});

/**
 * يبني سياق الطلب من شركة المضيف وعنوان الزائر.
 */
function requestContext(): ResetCodeContext {
  return { company: requireRequestCompany(), clientIp: clientAddress(getRequest()) };
}

/**
 * يضبط حالة HTTP 429 عند تجاوز حدود المعدّل، ويعيد الرد كما هو.
 */
function withRateLimitStatus<T extends { ok: boolean; error?: string }>(result: T): T {
  if (!result.ok && result.error === "RESET_RATE_LIMITED") setResponseStatus(429);
  return result;
}

/** الخطوة الأولى: المعرّف ← طلب ووجهات مخفية. */
export const startPasswordResetCode = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(startSchema, data))
  .handler(async ({ data }) => withRateLimitStatus(await startResetCode(requestContext(), data)));

/** الخطوة الثانية: إرسال الرمز على القناة المختارة. */
export const sendPasswordResetCode = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(sendSchema, data))
  .handler(async ({ data }) => withRateLimitStatus(await sendResetCode(requestContext(), data)));

/** الخطوة الثالثة: التحقق من الرمز وتعيين كلمة المرور الجديدة. */
export const confirmPasswordResetCode = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(confirmSchema, data))
  .handler(async ({ data }) => confirmResetCode(requestContext(), data));
