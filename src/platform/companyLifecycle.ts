import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { CompanyStatus } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import { COMPANY_NOT_FOUND } from "@/platform/companyStaffAccount";
import {
  removePrivateCompanyStorage,
  removePublicCompanyStorage,
} from "@/platform/companyStorageCleanup";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

/**
 * دورة حياة الشركة عند سوبر الأدمن: الأرشفة والاستعادة والحذف النهائي للشركة
 * الفارغة.
 *
 * Archive is a suspension the owner also wants out of the default list; the
 * data stays and restore brings the company back as it was. Each transition is
 * a database function (migration 346) that locks the row, changes it and
 * writes its platform audit row in one transaction, so this file never writes
 * an audit row itself: access cannot change without its audit entry.
 */

/** أقصى طول لسبب الأرشفة، كما يقبله قرار الإيقاف. */
const MAX_REASON_LENGTH = 500;

/** رمز فشل غير متوقع في عملية دورة الحياة؛ لا يحمل نص خطأ قاعدة البيانات. */
export const COMPANY_LIFECYCLE_FAILED = "COMPANY_LIFECYCLE_FAILED";

/** رموز الرفض التي ترفعها دوال دورة الحياة في قاعدة البيانات، كما هي. */
export const COMPANY_LIFECYCLE_ERROR_CODES = [
  "COMPANY_NOT_FOUND",
  "COMPANY_NOT_SUSPENDED",
  "COMPANY_NOT_EMPTY",
  "CONFIRM_NAME_MISMATCH",
  "ARCHIVE_REASON_INVALID",
  "PLATFORM_ACTOR_REQUIRED",
] as const;

/** مخطط أرشفة شركة؛ السبب إلزامي لأن الأرشفة إيقاف. */
export const archiveCompanySchema = z.object({
  companyId: z.string().uuid(),
  reason: z.string().trim().min(1).max(MAX_REASON_LENGTH),
});

/** مخطط استعادة شركة مؤرشفة. */
export const restoreCompanySchema = z.object({ companyId: z.string().uuid() });

/** مخطط الحذف النهائي؛ الاسم المكتوب يُقارَن في قاعدة البيانات. */
export const deleteEmptyCompanySchema = z.object({
  companyId: z.string().uuid(),
  confirmName: z.string().trim().min(1).max(240),
});

/** مخطط قراءة ما يمنع حذف شركة. */
export const companyDeletionSchema = z.object({ companyId: z.string().uuid() });

/** عدد السجلات من كل نوع يمنع حذف الشركة نهائياً، كما تعدّها قاعدة البيانات. */
export interface CompanyDeletionBlockers {
  contracts: number;
  invoices: number;
  payments: number;
  expenses: number;
  salaries: number;
}

/** ما يمنع حذف الشركة نهائياً، وهل الحذف متاح الآن. */
export interface CompanyDeletionState {
  canDelete: boolean;
  blockers: CompanyDeletionBlockers;
}

/** صف الشركة كما تقرؤه فحوص الحذف. */
interface CompanyDeletionTarget {
  status: CompanyStatus;
  name_ar: string;
  name_en: string | null;
}

/**
 * يحوّل رسالة خطأ دالة قاعدة البيانات إلى رمز الرفض الذي تفهمه اللوحة.
 *
 * Postgres reports `raise exception 'CODE'` with the code as the message, but
 * a driver may decorate it; the code is matched inside the message. Any other
 * failure becomes one fixed code, so no database text reaches the response.
 */
function lifecycleErrorCode(message: string | undefined): string {
  const code = COMPANY_LIFECYCLE_ERROR_CODES.find((candidate) => message?.includes(candidate));
  return code ?? COMPANY_LIFECYCLE_FAILED;
}

/**
 * يقرأ حالة الشركة واسميها كما تحتاجها فحوص الحذف.
 */
async function readDeletionTarget(companyId: string): Promise<CompanyDeletionTarget> {
  const { data, error } = await supabaseAdmin
    .from("companies")
    .select("status, name_ar, name_en")
    .eq("id", companyId)
    .maybeSingle();

  if (error) {
    throw new Error(COMPANY_LIFECYCLE_FAILED);
  }
  if (!data) {
    throw new Error(COMPANY_NOT_FOUND);
  }
  return data;
}

/**
 * يقرأ عدد السجلات التي تمنع حذف الشركة، من دالة قاعدة البيانات التي يحكم بها الحذف نفسه.
 */
async function readDeletionBlockers(companyId: string): Promise<CompanyDeletionBlockers> {
  const { data, error } = await supabaseAdmin.rpc("company_delete_blockers", {
    p_company_id: companyId,
  });
  if (error || !data) {
    throw new Error(COMPANY_LIFECYCLE_FAILED);
  }
  return {
    contracts: Number(data.contracts),
    invoices: Number(data.invoices),
    payments: Number(data.payments),
    expenses: Number(data.expenses),
    salaries: Number(data.salaries),
  };
}

/**
 * هل الشركة خالية من كل سجل يمنع حذفها؟
 */
function hasNoBlockers(blockers: CompanyDeletionBlockers): boolean {
  return Object.values(blockers).every((count) => count === 0);
}

/**
 * هل يطابق الاسم المكتوب اسم الشركة بالعربية أو الإنجليزية بعد قص الفراغات؟
 *
 * The same rule as the database function (`btrim` on both sides), so the
 * pre-check refuses exactly what the delete itself would refuse.
 */
function confirmNameMatches(typed: string, target: CompanyDeletionTarget): boolean {
  const trimmed = typed.trim();
  return (
    trimmed !== "" &&
    (trimmed === target.name_ar.trim() || trimmed === (target.name_en ?? "").trim())
  );
}

/**
 * يؤرشف شركة: يوقفها بسبب إلزامي ويخفيها من القائمة الافتراضية، وبياناتها باقية.
 *
 * `platform_archive_company` locks the row, writes the suspension and archive
 * columns and the `company.archive` audit row in one transaction. An already
 * archived company comes back as it is with nothing audited — no decision was
 * taken.
 */
export async function platformArchiveCompany(input: {
  companyId: string;
  reason: string;
}): Promise<{ companyId: string; archivedAt: string }> {
  const admin = await requirePlatformAdmin();
  const archive = parseServerInput(archiveCompanySchema, input);

  const { data, error } = await supabaseAdmin.rpc("platform_archive_company", {
    p_company_id: archive.companyId,
    p_reason: archive.reason,
    p_actor_id: admin.userId,
  });
  if (error) {
    throw new Error(lifecycleErrorCode(error.message));
  }
  if (!data?.archived_at) {
    throw new Error(COMPANY_LIFECYCLE_FAILED);
  }
  return { companyId: archive.companyId, archivedAt: data.archived_at };
}

/**
 * يستعيد شركة مؤرشفة ويعيد تفعيلها ببياناتها كما هي.
 *
 * `platform_restore_company` clears the suspension and archive columns and
 * writes the `company.restore` audit row in one transaction. A company that is
 * not archived comes back as it is with nothing audited.
 */
export async function platformRestoreCompany(input: {
  companyId: string;
}): Promise<{ companyId: string; status: CompanyStatus }> {
  const admin = await requirePlatformAdmin();
  const restore = parseServerInput(restoreCompanySchema, input);

  const { data, error } = await supabaseAdmin.rpc("platform_restore_company", {
    p_company_id: restore.companyId,
    p_actor_id: admin.userId,
  });
  if (error) {
    throw new Error(lifecycleErrorCode(error.message));
  }
  if (!data) {
    throw new Error(COMPANY_LIFECYCLE_FAILED);
  }
  return { companyId: restore.companyId, status: data.status };
}

/**
 * يحذف شركة موقوفة فارغة نهائياً بعد أن يكتب المشرف اسمها، مع ملفاتها.
 *
 * Order matters because storage is outside the database transaction:
 *
 * 1. Pre-check suspended, empty and name, so a refused delete removes no file.
 * 2. Remove the public-bucket files. A failure aborts with
 *    `COMPANY_STORAGE_CLEANUP_FAILED` before the database is touched, so the
 *    super admin can retry, and no public URL outlives a deleted company.
 * 3. `platform_delete_empty_company` re-checks everything under its locks,
 *    then purges, reserves the slug and audits in one transaction.
 * 4. Remove the private-bucket files, best-effort.
 *
 * A suspended company's staff have no company context and cannot upload, so
 * no public file appears between steps 2 and 3. If step 3 still refuses, the
 * company keeps its data but not its public images: the safe side, since the
 * other order could leave a deleted company's files on public URLs.
 */
export async function platformDeleteEmptyCompany(input: {
  companyId: string;
  confirmName: string;
}): Promise<{ companyId: string }> {
  const admin = await requirePlatformAdmin();
  const deletion = parseServerInput(deleteEmptyCompanySchema, input);

  const target = await readDeletionTarget(deletion.companyId);
  if (target.status !== "suspended") {
    throw new Error("COMPANY_NOT_SUSPENDED");
  }
  if (!hasNoBlockers(await readDeletionBlockers(deletion.companyId))) {
    throw new Error("COMPANY_NOT_EMPTY");
  }
  if (!confirmNameMatches(deletion.confirmName, target)) {
    throw new Error("CONFIRM_NAME_MISMATCH");
  }

  await removePublicCompanyStorage(deletion.companyId);

  const { error } = await supabaseAdmin.rpc("platform_delete_empty_company", {
    p_company_id: deletion.companyId,
    p_confirm_name: deletion.confirmName,
    p_actor_id: admin.userId,
  });
  if (error) {
    throw new Error(lifecycleErrorCode(error.message));
  }

  await removePrivateCompanyStorage(deletion.companyId);
  return { companyId: deletion.companyId };
}

/**
 * يقرأ ما يمنع حذف الشركة نهائياً، وهل الحذف متاح الآن.
 *
 * The screen uses this only to enable or disable the button and to say why;
 * the delete itself re-checks everything, so a stale answer here can never
 * let a company with records be deleted.
 */
export async function platformGetCompanyDeletion(input: {
  companyId: string;
}): Promise<CompanyDeletionState> {
  await requirePlatformAdmin();
  const lookup = parseServerInput(companyDeletionSchema, input);

  const target = await readDeletionTarget(lookup.companyId);
  const blockers = await readDeletionBlockers(lookup.companyId);

  return { canDelete: target.status === "suspended" && hasNoBlockers(blockers), blockers };
}
