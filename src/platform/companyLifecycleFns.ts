import { createServerFn } from "@tanstack/react-start";
import type { z } from "zod";

import { supabase } from "@/integrations/supabase/client";
import { parseServerInput } from "@/lib/parseServerInput";
import {
  archiveCompanySchema,
  companyDeletionSchema,
  deleteEmptyCompanySchema,
  platformArchiveCompany,
  platformCancelCompanyDeletion,
  platformDeleteEmptyCompany,
  platformGetCompanyDeletion,
  platformRestoreCompany,
  restoreCompanySchema,
  type CompanyDeletionState,
} from "@/platform/companyLifecycle";

/**
 * أغلفة دوال الخادم لأرشفة الشركة واستعادتها وحذفها، كما يستدعيها المتصفح.
 *
 * The operations live in `companyLifecycle.ts`; this file is only the browser
 * seam. The platform guard reads the caller's bearer token from the request,
 * while the browser session lives in local storage, so the token has to
 * travel with the call. The small helper is duplicated from `platformFns.ts`
 * on purpose, as `limitsFns.ts` does: that file is shared and keeps it private.
 */
const NO_PLATFORM_SESSION = "PLATFORM_ADMIN_REQUIRED";

/** مدخل أرشفة شركة كما تقبله اللوحة. */
export type ArchivePlatformCompanyInput = z.input<typeof archiveCompanySchema>;

/** مدخل الحذف النهائي كما تقبله اللوحة. */
export type DeletePlatformCompanyInput = z.input<typeof deleteEmptyCompanySchema>;

/**
 * ينفّذ عملية منصة مرفقاً بها رمز جلسة المشرف العام.
 */
async function callPlatformOperation<TOutput>(
  serverFn: (options: { data: unknown; headers: { Authorization: string } }) => Promise<TOutput>,
  input: unknown,
): Promise<TOutput> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error(NO_PLATFORM_SESSION);
  return serverFn({
    data: input,
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
}

/** يؤرشف شركة على الخادم. */
const archiveCompanyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(archiveCompanySchema, data))
  .handler(async ({ data }) => platformArchiveCompany(data));

/** يستعيد شركة مؤرشفة على الخادم. */
const restoreCompanyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(restoreCompanySchema, data))
  .handler(async ({ data }) => platformRestoreCompany(data));

/** يحذف شركة فارغة موقوفة نهائياً على الخادم. */
const deleteCompanyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(deleteEmptyCompanySchema, data))
  .handler(async ({ data }) => platformDeleteEmptyCompany(data));

/** يلغي حذف شركة بدأ ولم يكتمل، على الخادم. */
const cancelDeletionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(companyDeletionSchema, data))
  .handler(async ({ data }) => platformCancelCompanyDeletion(data));

/** يقرأ ما يمنع حذف شركة على الخادم. */
const fetchDeletionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseServerInput(companyDeletionSchema, data))
  .handler(async ({ data }) => platformGetCompanyDeletion(data));

/** يؤرشف شركة من المتصفح، مع رمز الجلسة. */
export function archivePlatformCompany(
  input: ArchivePlatformCompanyInput,
): Promise<{ companyId: string; archivedAt: string }> {
  return callPlatformOperation(archiveCompanyFn, input);
}

/** يستعيد شركة مؤرشفة من المتصفح، مع رمز الجلسة. */
export function restorePlatformCompany(input: { companyId: string }) {
  return callPlatformOperation(restoreCompanyFn, input);
}

/** يحذف شركة فارغة موقوفة نهائياً من المتصفح، مع رمز الجلسة. */
export function deletePlatformCompany(
  input: DeletePlatformCompanyInput,
): Promise<{ companyId: string }> {
  return callPlatformOperation(deleteCompanyFn, input);
}

/** يلغي حذف شركة بدأ ولم يكتمل من المتصفح، مع رمز الجلسة. */
export function cancelPlatformCompanyDeletion(input: {
  companyId: string;
}): Promise<{ companyId: string }> {
  return callPlatformOperation(cancelDeletionFn, input);
}

/** يقرأ ما يمنع حذف شركة من المتصفح، مع رمز الجلسة. */
export function fetchPlatformCompanyDeletion(input: {
  companyId: string;
}): Promise<CompanyDeletionState> {
  return callPlatformOperation(fetchDeletionFn, input);
}
