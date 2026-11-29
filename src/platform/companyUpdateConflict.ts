/**
 * رمز رفض حفظ بيانات شركة بُني على نسخة من صفها تغيّرت منذ تحميلها.
 *
 * Shared by the server update (`platformUpdateCompany`) and the company page,
 * which reads the company again when a save is refused with it. It lives
 * apart from `companies.ts` because that module is server-only.
 */
export const COMPANY_UPDATE_CONFLICT = "COMPANY_UPDATE_CONFLICT";
