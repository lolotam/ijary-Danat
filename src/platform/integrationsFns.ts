import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { supabase } from "@/integrations/supabase/client";
import type { PlatformIntegrationRow } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import {
  platformListIntegrations,
  platformSetIntegrationVisibility,
  setIntegrationVisibilitySchema,
  type PlatformIntegrationStatus,
  type SetIntegrationVisibilityInput,
} from "@/platform/integrations";

/**
 * رمز رفض الطلب الذي لا يحمل جلسة مشرف منصة.
 *
 * Mirrors `PLATFORM_ADMIN_REQUIRED` in `requirePlatformAdmin.server.ts` without
 * pulling server-only request APIs into the browser bundle.
 */
const NO_PLATFORM_SESSION = "PLATFORM_ADMIN_REQUIRED";

/**
 * ينفّذ عملية إدارة التكاملات على مستوى المنصة مرفقاً بها رمز جلسة المشرف العام.
 */
async function callPlatformIntegrationOperation<TOutput>(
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

/** يسرد حالة إظهار التكاملات وعدد الشركات المستخدمة لكل منها. */
const listIntegrationsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(z.object({}), data))
  .handler(async () => platformListIntegrations());

/** يحدّث حالة إظهار أو إخفاء تكامل محدّد على مستوى المنصة. */
const setIntegrationVisibilityFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(setIntegrationVisibilitySchema, data))
  .handler(async ({ data }) => platformSetIntegrationVisibility(data));

/** يقرأ حالة إظهار التكاملات من المتصفح مع رمز الجلسة. */
export function fetchPlatformIntegrations(): Promise<PlatformIntegrationStatus[]> {
  return callPlatformIntegrationOperation(listIntegrationsFn, {});
}

/** يحدّث حالة إظهار تكامل من المتصفح مع رمز الجلسة. */
export function setPlatformIntegrationVisibility(
  input: SetIntegrationVisibilityInput,
): Promise<PlatformIntegrationRow> {
  return callPlatformIntegrationOperation(setIntegrationVisibilityFn, input);
}
