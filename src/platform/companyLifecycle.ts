import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { CompanyStatus, Database } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import { writePlatformAudit } from "@/platform/audit";
import { COMPANY_NOT_FOUND } from "@/platform/companyStaffAccount";
import { removeCompanyStorage } from "@/platform/companyStorageCleanup";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

/**
 * دورة حياة الشركة عند سوبر الأدمن: الأرشفة والاستعادة والحذف النهائي للشركة
 * الفارغة.
 *
 * Archive is a suspension the owner also wants out of the default list; the
 * data stays and restore brings the company back as it was. Hard delete is
 * the database's job (`platform_delete_empty_company`, migration 346): it
 * re-checks every condition under a row lock and writes the `company.delete`
 * audit row in its own transaction, so this file never writes a second one.
 */

/** أقصى طول لسبب الأرشفة، كما يقبله قرار الإيقاف. */
const MAX_REASON_LENGTH = 500;

/** رموز الرفض التي ترفعها دالة الحذف في قاعدة البيانات، كما هي. */
export const COMPANY_DELETE_ERROR_CODES = [
  "COMPANY_NOT_FOUND",
  "COMPANY_NOT_SUSPENDED",
  "COMPANY_NOT_EMPTY",
  "CONFIRM_NAME_MISMATCH",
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

/** ما يمنع حذف الشركة نهائياً، وهل الحذف متاح الآن. */
export interface CompanyDeletionState {
  canDelete: boolean;
  blockers: { contracts: number; invoices: number; payments: number };
}

/** أعمدة الشركة التي تهم الأرشفة والاستعادة. */
const LIFECYCLE_COLUMNS =
  "id, status, suspended_at, suspended_reason, suspended_by, archived_at, archived_by";

/** صف الشركة كما تقرأه عمليات الأرشفة والاستعادة. */
interface CompanyLifecycleRow {
  id: string;
  status: CompanyStatus;
  suspended_at: string | null;
  suspended_reason: string | null;
  suspended_by: string | null;
  archived_at: string | null;
  archived_by: string | null;
}

/** لقطة الصف كما تُكتب في سجل تدقيق المنصة. */
type LifecycleSnapshot = {
  status: CompanyStatus;
  suspended_reason: string | null;
  archived_at: string | null;
};

/**
 * يبني لقطة الأرشفة كما تُكتب في سجل التدقيق.
 *
 * The audit records the columns in the database's own words, so a row can be
 * read without the screen that wrote it.
 */
function lifecycleSnapshot(row: CompanyLifecycleRow): LifecycleSnapshot {
  return {
    status: row.status,
    suspended_reason: row.suspended_reason,
    archived_at: row.archived_at,
  };
}

/**
 * يقرأ صف الشركة الذي يحمل حالتها وأرشفتها.
 */
async function readLifecycleRow(companyId: string): Promise<CompanyLifecycleRow> {
  const { data, error } = await supabaseAdmin
    .from("companies")
    .select(LIFECYCLE_COLUMNS)
    .eq("id", companyId)
    .maybeSingle();

  if (error) {
    throw new Error(`company lookup failed: ${error.message}`);
  }
  if (!data) {
    throw new Error(COMPANY_NOT_FOUND);
  }
  return data;
}

/**
 * يكتب تغيير الأرشفة على صف الشركة ويعيد ما استقر عليه.
 */
async function writeLifecycleRow(
  companyId: string,
  patch: Database["public"]["Tables"]["companies"]["Update"],
): Promise<CompanyLifecycleRow> {
  const { data, error } = await supabaseAdmin
    .from("companies")
    .update(patch)
    .eq("id", companyId)
    .select(LIFECYCLE_COLUMNS)
    .single();

  if (error || !data) {
    throw new Error(`company archive update failed: ${error?.message ?? "no row returned"}`);
  }
  return data;
}

/**
 * يؤرشف شركة: يوقفها بسبب إلزامي ويخفيها من القائمة الافتراضية، وبياناتها باقية.
 *
 * The suspension columns are written exactly as a suspension writes them,
 * because archive is a suspension: the company's staff and renters lose
 * access the same way, and the reason is the one the owner gave here. An
 * already archived company is returned as it is with nothing audited — no
 * decision was taken.
 */
export async function platformArchiveCompany(input: {
  companyId: string;
  reason: string;
}): Promise<{ companyId: string; archivedAt: string }> {
  const admin = await requirePlatformAdmin();
  const archive = parseServerInput(archiveCompanySchema, input);

  const company = await readLifecycleRow(archive.companyId);
  if (company.archived_at) {
    return { companyId: archive.companyId, archivedAt: company.archived_at };
  }

  const now = new Date().toISOString();
  const updated = await writeLifecycleRow(archive.companyId, {
    status: "suspended",
    suspended_at: now,
    suspended_reason: archive.reason,
    suspended_by: admin.userId,
    archived_at: now,
    archived_by: admin.userId,
  });

  await writePlatformAudit({
    action: "company.archive",
    entity: "company",
    entityId: archive.companyId,
    companyId: archive.companyId,
    actorId: admin.userId,
    before: lifecycleSnapshot(company),
    after: lifecycleSnapshot(updated),
  });

  return { companyId: archive.companyId, archivedAt: updated.archived_at ?? now };
}

/**
 * يستعيد شركة مؤرشفة ويعيد تفعيلها ببياناتها كما هي.
 *
 * The suspension columns are cleared as a reactivation clears them, so a live
 * company never shows the reason that once took it out of reach. A company
 * that is not archived is returned as it is with nothing audited.
 */
export async function platformRestoreCompany(input: {
  companyId: string;
}): Promise<{ companyId: string; status: CompanyStatus }> {
  const admin = await requirePlatformAdmin();
  const restore = parseServerInput(restoreCompanySchema, input);

  const company = await readLifecycleRow(restore.companyId);
  if (!company.archived_at) {
    return { companyId: restore.companyId, status: company.status };
  }

  const updated = await writeLifecycleRow(restore.companyId, {
    status: "active",
    suspended_at: null,
    suspended_reason: null,
    suspended_by: null,
    archived_at: null,
    archived_by: null,
  });

  await writePlatformAudit({
    action: "company.restore",
    entity: "company",
    entityId: restore.companyId,
    companyId: restore.companyId,
    actorId: admin.userId,
    before: lifecycleSnapshot(company),
    after: lifecycleSnapshot(updated),
  });

  return { companyId: restore.companyId, status: updated.status };
}

/**
 * يحوّل رسالة خطأ دالة الحذف إلى رمز الرفض الذي تفهمه اللوحة.
 *
 * Postgres reports `raise exception 'CODE'` with the code as the message, but
 * a driver may decorate it; the code is matched inside the message, and any
 * other failure keeps its message so it is not mistaken for a refusal.
 */
function deleteErrorCode(message: string): string {
  const code = COMPANY_DELETE_ERROR_CODES.find((candidate) => message.includes(candidate));
  return code ?? `company delete failed: ${message}`;
}

/**
 * يحذف شركة موقوفة فارغة نهائياً بعد أن يكتب المشرف اسمها، ثم ملفاتها.
 *
 * The database function is the only judge of whether the delete may happen:
 * it locks the row, re-checks suspended, empty and name, purges the rows,
 * reserves the slug and writes the audit row in one transaction. The files
 * are removed after it commits, best-effort, because storage is outside that
 * transaction and a leftover file of a deleted company is unreachable.
 */
export async function platformDeleteEmptyCompany(input: {
  companyId: string;
  confirmName: string;
}): Promise<{ companyId: string }> {
  const admin = await requirePlatformAdmin();
  const deletion = parseServerInput(deleteEmptyCompanySchema, input);

  const { error } = await supabaseAdmin.rpc("platform_delete_empty_company", {
    p_company_id: deletion.companyId,
    p_confirm_name: deletion.confirmName,
    p_actor_id: admin.userId,
  });
  if (error) {
    throw new Error(deleteErrorCode(error.message));
  }

  await removeCompanyStorage(deletion.companyId);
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

  const company = await readLifecycleRow(lookup.companyId);

  const { data, error } = await supabaseAdmin.rpc("company_delete_blockers", {
    p_company_id: lookup.companyId,
  });
  if (error || !data) {
    throw new Error(`company delete blockers failed: ${error?.message ?? "no result"}`);
  }

  const blockers = {
    contracts: Number(data.contracts),
    invoices: Number(data.invoices),
    payments: Number(data.payments),
  };
  const empty = blockers.contracts === 0 && blockers.invoices === 0 && blockers.payments === 0;

  return { canDelete: company.status === "suspended" && empty, blockers };
}
