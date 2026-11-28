import { companyStorageFolder } from "@/company/storagePath";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { COMPANY_DELETION_ATTEMPT_EXPIRED } from "@/platform/companyDeletionLease";

/**
 * حذف ملفات شركة تُحذف نهائياً من التخزين، على مرحلتين حول حذف قاعدة البيانات.
 *
 * Every company file lives under `companies/<company_id>/` (see
 * `src/company/storagePath.ts`), in one of the buckets below. The database
 * cannot remove storage objects itself, so the server does it, in two steps:
 *
 * - Public buckets first, before the database delete, and a failure aborts the
 *   delete. Their files are served at `/object/public/...` without consulting
 *   RLS (migration 304), so a file left behind stays reachable by anyone who
 *   holds its URL, company or no company.
 * - Private buckets after the database delete commits, best-effort. Only a
 *   policy can grant a read there, and every company policy ties the folder to
 *   a live company context, so a leftover is readable by `service_role` alone.
 */

/**
 * حاويات التخزين العامة: تُقدَّم ملفاتها بلا سياسة، فتُحذف قبل حذف الشركة.
 *
 * Mirrors the buckets the migrations create with `public = true`.
 */
export const PUBLIC_COMPANY_STORAGE_BUCKETS = ["branding", "landing", "property-images"] as const;

/**
 * حاويات التخزين الخاصة: لا تُقرأ إلا بسياسة، فتُحذف بعد حذف الشركة دون أن يفشل الحذف بسببها.
 *
 * Together with the public list, this mirrors every bucket the migrations
 * create; a bucket added later belongs in one of them, or its files outlive
 * the company.
 */
export const PRIVATE_COMPANY_STORAGE_BUCKETS = [
  "backups",
  "company-documents",
  "deposit-attachments",
  "employee-documents",
  "expense-attachments",
  "gmail-attachments",
  "payment-attachments",
  "report-documents",
  "tenant-documents",
  "tenant-messages",
  "whatsapp-media",
] as const;

/** رمز تعذّر حذف ملفات شركة من حاوية؛ يُسجَّل، ويُرجَع للوحة عند الحاويات العامة. */
export const COMPANY_STORAGE_CLEANUP_FAILED = "COMPANY_STORAGE_CLEANUP_FAILED";

/** أقصى عدد عناصر يقرأها طلب سرد واحد أو يحذفها طلب حذف واحد. */
const STORAGE_PAGE_SIZE = 1000;

/**
 * يرمي `COMPANY_DELETION_ATTEMPT_EXPIRED` إن انقضت ميزانية المحاولة، قبل أي طلب تخزين جديد.
 *
 * Checked before every storage call, so an attempt whose lease may run out
 * stops removing files instead of racing a cancel. No deadline means no limit
 * (the private cleanup, after the company is gone).
 */
function assertWithinBudget(deadline: number | undefined): void {
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new Error(COMPANY_DELETION_ATTEMPT_EXPIRED);
  }
}

/**
 * يجمع مسارات كل الملفات تحت مجلد في حاوية، بما فيها المجلدات الفرعية.
 *
 * Storage lists one folder level at a time, and a folder comes back as an
 * entry with no `id`; the walk descends into each one.
 */
async function collectFilePaths(
  bucket: string,
  folder: string,
  deadline: number | undefined,
): Promise<string[]> {
  const paths: string[] = [];
  for (let offset = 0; ; offset += STORAGE_PAGE_SIZE) {
    assertWithinBudget(deadline);
    const { data, error } = await supabaseAdmin.storage
      .from(bucket)
      .list(folder, { limit: STORAGE_PAGE_SIZE, offset });
    if (error) {
      throw new Error(COMPANY_STORAGE_CLEANUP_FAILED);
    }
    const entries = data ?? [];
    for (const entry of entries) {
      const path = `${folder}/${entry.name}`;
      if (entry.id === null) {
        paths.push(...(await collectFilePaths(bucket, path, deadline)));
      } else {
        paths.push(path);
      }
    }
    if (entries.length < STORAGE_PAGE_SIZE) {
      return paths;
    }
  }
}

/**
 * يحذف ملفات الشركة من حاوية واحدة على دفعات.
 */
async function removeCompanyFilesFromBucket(
  bucket: string,
  companyId: string,
  deadline: number | undefined,
): Promise<void> {
  const paths = await collectFilePaths(bucket, companyStorageFolder(companyId), deadline);
  for (let start = 0; start < paths.length; start += STORAGE_PAGE_SIZE) {
    assertWithinBudget(deadline);
    const { error } = await supabaseAdmin.storage
      .from(bucket)
      .remove(paths.slice(start, start + STORAGE_PAGE_SIZE));
    if (error) {
      throw new Error(COMPANY_STORAGE_CLEANUP_FAILED);
    }
  }
}

/**
 * يحاول حذف ملفات الشركة من كل حاوية في القائمة، ويعيد عدد الحاويات التي تعذّر حذفها.
 *
 * Each bucket is tried on its own, so one failing bucket does not keep the
 * others' files. A spent budget is not a bucket failure: it stops the whole
 * run at once. A failure is logged with the code and the bucket name only:
 * a storage error message can carry a signed path or a key, and the log must
 * never hold either.
 */
async function removeFromBuckets(
  buckets: readonly string[],
  companyId: string,
  deadline?: number,
): Promise<number> {
  let failures = 0;
  for (const bucket of buckets) {
    try {
      await removeCompanyFilesFromBucket(bucket, companyId, deadline);
    } catch (cause) {
      if (cause instanceof Error && cause.message === COMPANY_DELETION_ATTEMPT_EXPIRED) {
        throw cause;
      }
      console.error(COMPANY_STORAGE_CLEANUP_FAILED, { bucket, companyId });
      failures += 1;
    }
  }
  return failures;
}

/**
 * يحذف ملفات الشركة من الحاويات العامة قبل `deadline`، ويرمي `COMPANY_STORAGE_CLEANUP_FAILED` إن تعذّر شيء منها.
 *
 * Runs before the database delete, so a failure leaves the company in place
 * and the super admin can retry. Deleting the company while one of its public
 * files still answers its URL is the outcome this order exists to avoid.
 * `deadline` (epoch ms) ends the attempt's cleanup budget: past it no storage
 * call is issued and `COMPANY_DELETION_ATTEMPT_EXPIRED` is thrown.
 */
export async function removePublicCompanyStorage(
  companyId: string,
  deadline: number,
): Promise<void> {
  if ((await removeFromBuckets(PUBLIC_COMPANY_STORAGE_BUCKETS, companyId, deadline)) > 0) {
    throw new Error(COMPANY_STORAGE_CLEANUP_FAILED);
  }
}

/**
 * يحذف ملفات الشركة من الحاويات الخاصة بعد حذفها، ولا يرمي خطأً أبداً.
 *
 * The company is already gone when this runs, so a storage failure must not
 * turn a finished delete into an error; the failure is logged for a sweep.
 */
export async function removePrivateCompanyStorage(companyId: string): Promise<void> {
  await removeFromBuckets(PRIVATE_COMPANY_STORAGE_BUCKETS, companyId);
}
