import type { PlatformCompanyRow } from "@/platform/companies";

/** حقول نموذج تعديل الشركة. */
export interface CompanyForm {
  nameAr: string;
  nameEn: string;
  email: string;
  phone: string;
  whatsapp: string;
  addressAr: string;
  addressEn: string;
}

/** بيانات الشركة المحفوظة التي يعرضها النموذج، من صف القراءة أو من رد الحفظ. */
type StoredCompanyFields = Pick<
  PlatformCompanyRow,
  "nameAr" | "nameEn" | "email" | "phone" | "whatsapp" | "addressAr" | "addressEn"
>;

/** اسم حقل واحد من نموذج تعديل الشركة. */
export type CompanyFormField = keyof CompanyForm;

/** ما يُرسل لتحديث الشركة: الحقول التي عدّلها المشرف فقط. */
export type CompanyFormPatch = Partial<{
  nameAr: string;
  nameEn: string;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  addressAr: string | null;
  addressEn: string | null;
}>;

/**
 * يحوّل حقلاً فارغاً إلى `null`، لأن الحقل الفارغ يمسح القيمة لا يتركها.
 */
function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * يبني نموذج التعديل من بيانات الشركة كما حُفظت.
 */
export function formFromCompany(company: StoredCompanyFields): CompanyForm {
  return {
    nameAr: company.nameAr,
    nameEn: company.nameEn,
    email: company.email ?? "",
    phone: company.phone ?? "",
    whatsapp: company.whatsapp ?? "",
    addressAr: company.addressAr ?? "",
    addressEn: company.addressEn ?? "",
  };
}

/**
 * يدمج صف الشركة المقروء في النموذج: الحقل الذي عدّله المشرف يبقى كما كتبه، والباقي يأخذ القيمة المحفوظة.
 *
 * Another admin may have changed a field the form shows; a refresh must show
 * that change without discarding what this admin is typing elsewhere.
 */
export function mergeLoadedCompany(
  form: CompanyForm,
  loaded: StoredCompanyFields,
  edited: ReadonlySet<CompanyFormField>,
): CompanyForm {
  const stored = formFromCompany(loaded);
  const merged = { ...stored };
  for (const field of edited) {
    merged[field] = form[field];
  }
  return merged;
}

/**
 * يبني طلب التحديث من الحقول التي عدّلها المشرف فقط.
 *
 * A field the admin did not touch is left out, so saving cannot write back a
 * value another admin has changed since this page loaded. The server patches
 * only the fields a request names (`platformUpdateCompany`).
 */
export function patchFromEditedFields(
  form: CompanyForm,
  edited: ReadonlySet<CompanyFormField>,
): CompanyFormPatch {
  const patch: CompanyFormPatch = {};
  for (const field of edited) {
    if (field === "nameAr" || field === "nameEn") {
      patch[field] = form[field];
    } else {
      patch[field] = emptyToNull(form[field]);
    }
  }
  return patch;
}
