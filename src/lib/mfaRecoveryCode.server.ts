import { createHmac, randomBytes } from "node:crypto";

/** الأبجدية غير الملتبسة لرموز الاسترداد (32 حرفاً: لا 0/O ولا 1/I/L). */
export const RECOVERY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const CODE_SEGMENT_LENGTH = 4;
const CODE_CHARACTER_COUNT = CODE_SEGMENT_LENGTH * 2;
const DEFAULT_RECOVERY_CODE_COUNT = 10;

/**
 * يولّد رمز استرداد واحداً بصيغة `XXXX-XXXX` باستخدام `crypto.randomBytes`.
 *
 * `RECOVERY_CODE_ALPHABET` has 32 characters (a power of two), so masking each
 * random byte with `& 31` maps uniformly onto the alphabet with zero modulo bias.
 */
function generateSingleRecoveryCode(): string {
  const bytes = randomBytes(CODE_CHARACTER_COUNT);
  let raw = "";
  for (let i = 0; i < CODE_CHARACTER_COUNT; i += 1) {
    raw += RECOVERY_CODE_ALPHABET[bytes[i] & 31];
  }
  return `${raw.slice(0, CODE_SEGMENT_LENGTH)}-${raw.slice(CODE_SEGMENT_LENGTH)}`;
}

/**
 * يولّد مجموعة فريدة من رموز الاسترداد بالعدد المطلوب (الافتراضي 10 رموز).
 */
export function generateRecoveryCodes(count = DEFAULT_RECOVERY_CODE_COUNT): string[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError("Recovery code count must be a non-negative integer.");
  }
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(generateSingleRecoveryCode());
  }
  return [...codes];
}

/**
 * يطبّع رمز الاسترداد المدخل بتحويله إلى أحرف كبيرة وإزالة أي محارف غير أبجدية رقمية.
 */
export function normaliseRecoveryCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * يحسب بصمة HMAC-SHA256 سداسية عشرية لرمز استرداد مطبَّع باستخدام الفلفل السري.
 */
export function hashRecoveryCode(normalised: string, pepper: string): string {
  return createHmac("sha256", pepper).update(normalised).digest("hex");
}

/**
 * يقرأ الفلفل السري لرموز الاسترداد من متغير البيئة `MFA_RECOVERY_CODE_PEPPER`، ويرفض التشغيل عند غيابه.
 *
 * Fails closed when the secret is missing or blank so codes are never hashed
 * with an empty or predictable key.
 */
export function readRecoveryPepper(): string {
  const pepper = process.env.MFA_RECOVERY_CODE_PEPPER?.trim() ?? "";
  if (!pepper) {
    throw new Error("Missing MFA_RECOVERY_CODE_PEPPER environment variable.");
  }
  return pepper;
}
