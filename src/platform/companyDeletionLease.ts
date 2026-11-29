/**
 * مدد محاولة حذف الشركة: عمر المحاولة التي تكتمل، وعمر المحاولة المتروكة، وميزانية حذف الملفات على الخادم.
 *
 * Storage calls sit outside the database transaction, so the row lock cannot
 * keep a cancel out while an attempt removes files. Instead each attempt is
 * open in the database (`companies.deletion_attempt_at`, migration 347) until
 * the server ends it, which it does only once every storage request it sent
 * has answered. Begin and cancel are refused while an attempt is open and not
 * stale; the final delete refuses an attempt older than the lease. A SQL test
 * checks the values here equal the database's.
 */

/** أقصى عمر بالدقائق لمحاولة حذف تكتمل، كما تعيده `company_deletion_attempt_lease()`. */
export const COMPANY_DELETION_LEASE_MINUTES = 15;

/**
 * العمر بالساعات الذي تُعدّ بعده محاولة مفتوحة متروكة، كما تعيده `company_deletion_stale_attempt()`.
 *
 * 24 hours: an attempt stays open only when the server could not prove its
 * storage requests finished, or died mid-attempt. No storage request stays
 * open anywhere near this long, so past it a cancel or a new attempt is safe.
 */
export const COMPANY_DELETION_STALE_ATTEMPT_HOURS = 24;

/**
 * أقصى وقت بالمللي ثانية يصدر فيه الخادم طلبات حذف ملفات أو يتركها مفتوحة، محسوباً من لحظة استدعاء بدء الحذف.
 *
 * 10 minutes: three public buckets, listed and removed 1000 files a call, fit
 * well inside it. Every storage request is aborted when it runs out, so it
 * ends before the 15-minute lease does.
 */
export const COMPANY_DELETION_CLEANUP_BUDGET_MS = 10 * 60 * 1000;

/** رمز محاولة حذف تجاوزت مدتها؛ تُعاد المحاولة فتبدأ محاولة جديدة. */
export const COMPANY_DELETION_ATTEMPT_EXPIRED = "COMPANY_DELETION_ATTEMPT_EXPIRED";
