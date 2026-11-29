import { z } from "zod";

import { createServiceStorageClient, supabaseAdmin } from "@/integrations/supabase/client.server";
import type { CompanyStatus } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import { createBoundedStorageFetch } from "@/platform/boundedStorageFetch";
import {
  COMPANY_DELETION_ATTEMPT_EXPIRED,
  COMPANY_DELETION_CLEANUP_BUDGET_MS,
} from "@/platform/companyDeletionLease";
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
 * a database function (migrations 346 and 347) that locks the row, changes it
 * and writes its platform audit row in one transaction, so this file never
 * writes an audit row itself: access cannot change without its audit entry.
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
  "COMPANY_DELETION_IN_PROGRESS",
  "COMPANY_DELETION_NOT_STARTED",
  "COMPANY_DELETION_BUSY",
  COMPANY_DELETION_ATTEMPT_EXPIRED,
] as const;

/** مخطط أرشفة شركة؛ السبب إلزامي لأن الأرشفة إيقاف. */
export const archiveCompanySchema = z.object({
  companyId: z.string().uuid(),
  reason: z.string().trim().min(1).max(MAX_REASON_LENGTH),
});

/** مخطط استعادة شركة مؤرشفة. */
export const restoreCompanySchema = z.object({ companyId: z.string().uuid() });

/**
 * مخطط الحذف النهائي؛ الاسم يُرسَل كما كُتب، وقاعدة البيانات وحدها تقارنه.
 *
 * No `trim()` here: JavaScript trims tabs and non-breaking spaces too, while
 * the database's `btrim` removes spaces only, so trimming here could turn a
 * name the database refuses into one it accepts.
 */
export const deleteEmptyCompanySchema = z.object({
  companyId: z.string().uuid(),
  confirmName: z.string().min(1).max(240),
});

/** مخطط قراءة ما يمنع حذف شركة، أو إلغاء حذف بدأ. */
export const companyDeletionSchema = z.object({ companyId: z.string().uuid() });

/** عدد السجلات من كل نوع يمنع حذف الشركة نهائياً، كما تعدّها قاعدة البيانات. */
export interface CompanyDeletionBlockers {
  contracts: number;
  invoices: number;
  concessionInvoices: number;
  payments: number;
  paymentRequests: number;
  expenses: number;
  salaries: number;
  renterHistory: number;
}

/** ما يمنع حذف الشركة نهائياً، وهل الحذف متاح الآن، ومتى بدأ إن كان قد بدأ. */
export interface CompanyDeletionState {
  canDelete: boolean;
  blockers: CompanyDeletionBlockers;
  /** وقت بدء حذف لم يكتمل؛ `null` حين لم يبدأ حذف. */
  deletionStartedAt: string | null;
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
 * يقرأ حالة الشركة وعلامة بدء حذفها كما تعرضها منطقة الحذف.
 */
async function readDeletionTarget(
  companyId: string,
): Promise<{ status: CompanyStatus; deletion_started_at: string | null }> {
  const { data, error } = await supabaseAdmin
    .from("companies")
    .select("status, deletion_started_at")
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
    concessionInvoices: Number(data.concession_invoices),
    payments: Number(data.payments),
    paymentRequests: Number(data.payment_requests),
    expenses: Number(data.expenses),
    salaries: Number(data.salaries),
    renterHistory: Number(data.renter_history),
  };
}

/**
 * هل الشركة خالية من كل سجل يمنع حذفها؟
 */
function hasNoBlockers(blockers: CompanyDeletionBlockers): boolean {
  return Object.values(blockers).every((count) => count === 0);
}

/**
 * يؤرشف شركة: يوقفها بسبب إلزامي ويخفيها من القائمة الافتراضية، وبياناتها باقية.
 *
 * `platform_archive_company` locks the row, writes the suspension and archive
 * columns and the `company.archive` audit row in one transaction. An already
 * archived company comes back as it is with nothing audited — no decision was
 * taken. A company whose deletion has started is refused.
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
 * not archived comes back as it is with nothing audited. A company whose
 * deletion has started is refused.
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
 * Storage is outside the database transaction, so the database decides
 * before any file is touched:
 *
 * 1. `platform_begin_company_deletion` checks the actor, the suspension, the
 *    blockers and the typed name under the row lock, then marks the company
 *    as being deleted. From here it cannot be restored, archived or
 *    activated. A refusal here removes no file. Each begin, a retry too,
 *    opens an attempt and returns its token; it is refused with
 *    `COMPANY_DELETION_BUSY` while another attempt is open.
 * 2. Remove the public-bucket files through a storage client whose every
 *    request is bounded by `COMPANY_DELETION_CLEANUP_BUDGET_MS` from before
 *    begin: none starts after it, and one still open then is aborted. A
 *    failure stops with `COMPANY_STORAGE_CLEANUP_FAILED`, a spent budget
 *    with `COMPANY_DELETION_ATTEMPT_EXPIRED`; the marker stays, so the super
 *    admin can retry or cancel. Some public files may already be gone.
 * 3. The budget is checked again once cleanup returns; past it the attempt
 *    stops with `COMPANY_DELETION_ATTEMPT_EXPIRED` and the company row is
 *    not deleted, though public files may already have been removed.
 *    Then `platform_delete_empty_company` requires the marker and this
 *    attempt's token, re-checks everything under its locks, then purges,
 *    reserves the slug and audits in one transaction.
 * 4. If the delete did not finish, the attempt is ended, but only when every
 *    removal request was confirmed by a 2xx (see `endDeletionAttempt`). A
 *    failed list fails the attempt without keeping it open. After a finished
 *    delete there is no row left.
 * 5. Remove the private-bucket files, best-effort.
 *
 * The typed name is passed as typed: only the database compares it.
 */
export async function platformDeleteEmptyCompany(input: {
  companyId: string;
  confirmName: string;
}): Promise<{ companyId: string }> {
  const admin = await requirePlatformAdmin();
  const deletion = parseServerInput(deleteEmptyCompanySchema, input);

  const deadline = Date.now() + COMPANY_DELETION_CLEANUP_BUDGET_MS;
  const begun = await supabaseAdmin.rpc("platform_begin_company_deletion", {
    p_company_id: deletion.companyId,
    p_confirm_name: deletion.confirmName,
    p_actor_id: admin.userId,
  });
  if (begun.error) {
    throw new Error(lifecycleErrorCode(begun.error.message));
  }
  const attemptAt = begun.data?.deletion_attempt_at;
  if (!attemptAt) {
    throw new Error(COMPANY_LIFECYCLE_FAILED);
  }

  const requests = createBoundedStorageFetch(deadline);
  let deleted = false;
  try {
    await removePublicCompanyStorage(deletion.companyId, {
      storage: createServiceStorageClient(requests.fetch),
      deadline,
    });
    // Cleanup may finish just past the budget; the final delete must not
    // start then, since the lease it relies on is measured from begin.
    if (Date.now() >= deadline) {
      throw new Error(COMPANY_DELETION_ATTEMPT_EXPIRED);
    }
    const { error } = await supabaseAdmin.rpc("platform_delete_empty_company", {
      p_company_id: deletion.companyId,
      p_confirm_name: deletion.confirmName,
      p_actor_id: admin.userId,
      p_attempt_at: attemptAt,
    });
    if (error) {
      throw new Error(lifecycleErrorCode(error.message));
    }
    deleted = true;
  } finally {
    requests.close();
    // After a finished delete the row is gone and there is no attempt to end.
    if (!deleted && requests.allRemovalsConfirmed()) {
      await endDeletionAttempt(deletion.companyId, attemptAt);
    }
  }

  await removePrivateCompanyStorage(deletion.companyId);
  return { companyId: deletion.companyId };
}

/** رمز تعذّر إغلاق محاولة حذف في قاعدة البيانات؛ يُسجَّل فقط. */
const COMPANY_DELETION_ATTEMPT_END_FAILED = "COMPANY_DELETION_ATTEMPT_END_FAILED";

/**
 * يغلق محاولة حذف لم تنتهِ بالحذف في قاعدة البيانات بعد أن تأكد كل طلب حذف ملفات أرسلته، فيصبح الإلغاء أو محاولة جديدة ممكنين.
 *
 * Called only when the delete did not finish and every removal request was
 * confirmed by a 2xx: an attempt with a removal that was cut off, or answered
 * 4xx or 5xx, stays open, and begin and cancel wait for it to go stale
 * (24 hours), because none of those proves Storage stopped deleting. A
 * failure here is logged, not thrown: it runs in a `finally`, and throwing
 * would hide the attempt's own outcome; the attempt then stays open until it
 * is stale, as above.
 */
async function endDeletionAttempt(companyId: string, attemptAt: string): Promise<void> {
  const { error } = await supabaseAdmin.rpc("platform_end_company_deletion_attempt", {
    p_company_id: companyId,
    p_attempt_at: attemptAt,
  });
  if (error) {
    console.error(COMPANY_DELETION_ATTEMPT_END_FAILED, { companyId });
  }
}

/**
 * يلغي حذف شركة بدأ ولم يكتمل، فتعود شركة موقوفة عادية.
 *
 * `platform_cancel_company_deletion` clears the marker and writes the
 * `company.delete_cancelled` audit row in one transaction. Public files that
 * were already removed are not brought back. While an attempt is open and
 * not stale it refuses with `COMPANY_DELETION_BUSY`: that attempt may still
 * be removing files.
 */
export async function platformCancelCompanyDeletion(input: {
  companyId: string;
}): Promise<{ companyId: string }> {
  const admin = await requirePlatformAdmin();
  const cancel = parseServerInput(companyDeletionSchema, input);

  const { error } = await supabaseAdmin.rpc("platform_cancel_company_deletion", {
    p_company_id: cancel.companyId,
    p_actor_id: admin.userId,
  });
  if (error) {
    throw new Error(lifecycleErrorCode(error.message));
  }
  return { companyId: cancel.companyId };
}

/**
 * يقرأ ما يمنع حذف الشركة نهائياً، وهل الحذف متاح الآن، وهل بدأ حذف لم يكتمل.
 *
 * The screen uses this only to enable or disable the button, to say why, and
 * to offer retry and cancel while a deletion is in progress; the database
 * re-checks everything, so a stale answer here can never let a company with
 * records be deleted.
 */
export async function platformGetCompanyDeletion(input: {
  companyId: string;
}): Promise<CompanyDeletionState> {
  await requirePlatformAdmin();
  const lookup = parseServerInput(companyDeletionSchema, input);

  const target = await readDeletionTarget(lookup.companyId);
  const blockers = await readDeletionBlockers(lookup.companyId);

  return {
    canDelete: target.status === "suspended" && hasNoBlockers(blockers),
    blockers,
    deletionStartedAt: target.deletion_started_at,
  };
}
