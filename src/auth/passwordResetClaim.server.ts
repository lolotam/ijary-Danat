/**
 * نتيجة حجز إرسال رمز الاستعادة: فاز به هذا الطلب، أو سبقه طلب آخر، أو رفضت قاعدة
 * البيانات بصمة جديدة لأن كتابة كلمة مرور للمستخدم قيد التنفيذ.
 */
export type ResetSendClaim = "claimed" | "lost" | "write_in_flight";

/**
 * رمز Postgres الذي يرفض به `guard_password_reset_code` (migration 350) بصمة رمز جديدة
 * ما دام للمستخدم حجز كتابة حيّ.
 */
const WRITE_IN_FLIGHT_SQLSTATE = "55000";

/**
 * يحوّل ردّ تحديث الحجز (compare-and-set) إلى نتيجته، ويرمي برمز ثابت لأي خطأ آخر.
 *
 * Shared by the company and the platform send paths: both write the hash
 * through the same guard. The table name in the thrown message is fixed
 * text; the PostgREST error text never leaves this function.
 */
export function resetSendClaimOutcome(
  table: string,
  error: { code?: string } | null,
  rows: unknown[] | null,
): ResetSendClaim {
  if (error?.code === WRITE_IN_FLIGHT_SQLSTATE) return "write_in_flight";
  if (error) throw new Error(`${table} update failed`);
  return (rows ?? []).length === 1 ? "claimed" : "lost";
}
