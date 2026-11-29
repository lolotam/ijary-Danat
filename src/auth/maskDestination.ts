/**
 * إخفاء وجهات إرسال رمز استعادة كلمة المرور قبل عرضها على الشاشة.
 *
 * Browser-safe on purpose: the server builds every mask the forgot-password
 * screen shows (real and decoy alike, spec B4), and the same two functions
 * keep the shape identical wherever a mask is produced, so a decoy can never
 * be told apart by its formatting.
 */

/**
 * يخفي البريد الإلكتروني فيُبقي أول حرف من الاسم والنطاق كاملاً: `w***@gmail.com`.
 *
 * The domain stays visible because it is what lets the owner recognise their
 * own address; the local part is reduced to one character so the address
 * itself is not disclosed to whoever typed the identifier.
 */
export function maskEmail(email: string): string {
  const value = email.trim().toLowerCase();
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return "***";
  return `${value[0]}***@${value.slice(at + 1)}`;
}

/**
 * يخفي رقم الجوال فيُبقي آخر أربعة أرقام فقط: `****1234`.
 *
 * Only digits count, so `+965 5123-4567` and `51234567` mask the same way —
 * the mask of a typed phone must equal the mask a real account would show.
 */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `****${digits.slice(-4)}`;
}
