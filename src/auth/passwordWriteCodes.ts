/**
 * رموز ثابتة لكتابة كلمة المرور يشترك فيها الخادم والشاشات (D7).
 *
 * Kept out of the `.server` modules so client screens can compare against
 * them without importing server code.
 */

/** رمز الخطأ الثابت حين تكون كتابة أخرى لكلمة مرور المستخدم قيد التنفيذ أو في فترة الانتظار. */
export const PASSWORD_WRITE_BUSY = "PASSWORD_WRITE_BUSY";

/** رمز التحذير الثابت حين تُعاد كلمة المرور المؤقتة رغم فشل خطوة تنظيف بعدها. */
export const RESET_CLEANUP_FAILED = "RESET_CLEANUP_FAILED";
