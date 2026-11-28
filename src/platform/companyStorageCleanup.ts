import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * حذف ملفات شركة محذوفة من التخزين، بعد أن تحذف قاعدة البيانات صفوفها.
 *
 * Every company file lives under `companies/<company_id>/` (see
 * `src/company/storagePath.ts`), in one of the buckets below. The database
 * cannot remove storage objects itself, so the server does it after the
 * delete has committed. It is best-effort by design: the company is already
 * gone, and a file left behind is unreachable (no company, no policy grants
 * it), so a storage failure must not turn a finished delete into an error.
 */

/**
 * كل حاويات التخزين التي يحفظ فيها المشروع ملفات الشركات.
 *
 * The list mirrors the bucket ids the migrations create and the code writes
 * to; a bucket added later belongs here too, or its files outlive the company.
 */
export const COMPANY_STORAGE_BUCKETS = [
  "backups",
  "branding",
  "company-documents",
  "deposit-attachments",
  "employee-documents",
  "expense-attachments",
  "gmail-attachments",
  "landing",
  "payment-attachments",
  "property-images",
  "report-documents",
  "tenant-documents",
  "tenant-messages",
  "whatsapp-media",
] as const;

/** رمز السجل عند تعذّر حذف ملفات شركة من حاوية. */
export const COMPANY_STORAGE_CLEANUP_FAILED = "COMPANY_STORAGE_CLEANUP_FAILED";

/** أقصى عدد عناصر يقرأها طلب سرد واحد أو يحذفها طلب حذف واحد. */
const STORAGE_PAGE_SIZE = 1000;

/**
 * يجمع مسارات كل الملفات تحت مجلد في حاوية، بما فيها المجلدات الفرعية.
 *
 * Storage lists one folder level at a time, and a folder comes back as an
 * entry with no `id`; the walk descends into each one.
 */
async function collectFilePaths(bucket: string, folder: string): Promise<string[]> {
  const paths: string[] = [];
  for (let offset = 0; ; offset += STORAGE_PAGE_SIZE) {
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
        paths.push(...(await collectFilePaths(bucket, path)));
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
async function removeCompanyFilesFromBucket(bucket: string, companyId: string): Promise<void> {
  const paths = await collectFilePaths(bucket, `companies/${companyId}`);
  for (let start = 0; start < paths.length; start += STORAGE_PAGE_SIZE) {
    const { error } = await supabaseAdmin.storage
      .from(bucket)
      .remove(paths.slice(start, start + STORAGE_PAGE_SIZE));
    if (error) {
      throw new Error(COMPANY_STORAGE_CLEANUP_FAILED);
    }
  }
}

/**
 * يحذف ملفات الشركة من كل الحاويات، ولا يرمي خطأً أبداً.
 *
 * Each bucket is tried on its own, so one failing bucket does not keep the
 * others' files. A failure is logged with the code and the bucket name only:
 * a storage error message can carry a signed path or a key, and the log must
 * never hold either.
 */
export async function removeCompanyStorage(companyId: string): Promise<void> {
  for (const bucket of COMPANY_STORAGE_BUCKETS) {
    try {
      await removeCompanyFilesFromBucket(bucket, companyId);
    } catch {
      console.error(COMPANY_STORAGE_CLEANUP_FAILED, { bucket, companyId });
    }
  }
}
