import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { supabase } from "@/integrations/supabase/client";
import { parseServerInput } from "@/lib/parseServerInput";
import type { EmailTestResult } from "@/lib/emailTestErrors";
import {
  getPlatformEmailConfig,
  sendPlatformTestEmail as sendPlatformTestEmailServer,
  sendPlatformTestEmailSchema,
  type PlatformEmailConfig,
  type SendPlatformTestEmailInput,
} from "@/platform/platformEmail";

/**
 * رمز رفض الطلب الذي لا يحمل جلسة مشرف منصة.
 *
 * Mirrors `PLATFORM_ADMIN_REQUIRED` in `requirePlatformAdmin.server.ts` without
 * pulling server-only request APIs into the browser bundle.
 */
const NO_PLATFORM_SESSION = "PLATFORM_ADMIN_REQUIRED";

/**
 * ينفّذ عملية بريد المنصة مرفقاً بها رمز جلسة المشرف العام.
 */
async function callPlatformEmailOperation<TOutput>(
  serverFn: (options: { data: unknown; headers: { Authorization: string } }) => Promise<TOutput>,
  input: unknown,
): Promise<TOutput> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    throw new Error(NO_PLATFORM_SESSION);
  }
  return serverFn({
    data: input,
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
}

/** يقرأ إعدادات بريد المنصة من الخادم. */
const getPlatformEmailConfigFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(z.object({}), data))
  .handler(async () => getPlatformEmailConfig());

/** يرسل بريد اختباري عبر مُرسِل المنصة. */
const sendPlatformTestEmailFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(sendPlatformTestEmailSchema, data))
  .handler(async ({ data }) => sendPlatformTestEmailServer(data));

/** يقرأ إعدادات بريد المنصة من المتصفح مع رمز الجلسة. */
export function fetchPlatformEmailConfig(): Promise<PlatformEmailConfig> {
  return callPlatformEmailOperation(getPlatformEmailConfigFn, {});
}

/** يرسل بريد اختباري للمنصة من المتصفح مع رمز الجلسة. */
export function sendPlatformTestEmail(input: SendPlatformTestEmailInput): Promise<EmailTestResult> {
  return callPlatformEmailOperation(sendPlatformTestEmailFn, input);
}
