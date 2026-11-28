/**
 * مدد محاولة حذف الشركة: عقد المحاولة في قاعدة البيانات، وميزانية حذف الملفات على الخادم.
 *
 * Storage calls sit outside the database transaction, so the row lock cannot
 * keep a cancel out while an attempt removes files. Instead each attempt holds
 * a lease (`companies.deletion_attempt_at` + `company_deletion_attempt_lease()`,
 * migration 347): cancel is refused inside it, and the final delete refuses an
 * attempt past it. The server keeps its side by issuing no storage call once
 * its budget is spent, so the lease outlives every attempt by the margin
 * below. A SQL test checks the lease here equals the database's.
 */

/** مدة عقد محاولة الحذف بالدقائق، كما تعيدها `company_deletion_attempt_lease()`. */
export const COMPANY_DELETION_LEASE_MINUTES = 15;

/**
 * أقصى وقت بالمللي ثانية يصدر فيه الخادم طلبات حذف ملفات، محسوباً من لحظة استدعاء بدء الحذف.
 *
 * 10 minutes: three public buckets, listed and removed 1000 files a call, fit
 * well inside it. The 5 minutes left of the lease cover a storage call already
 * in flight when the budget runs out.
 */
export const COMPANY_DELETION_CLEANUP_BUDGET_MS = 10 * 60 * 1000;

/** رمز محاولة حذف تجاوزت مدتها؛ تُعاد المحاولة فتبدأ عقداً جديداً. */
export const COMPANY_DELETION_ATTEMPT_EXPIRED = "COMPANY_DELETION_ATTEMPT_EXPIRED";
