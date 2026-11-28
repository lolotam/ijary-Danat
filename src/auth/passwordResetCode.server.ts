import { createHmac, hkdfSync, randomInt } from "node:crypto";

import { maskEmail, maskPhone } from "@/auth/maskDestination";
import { classifyIdentifier, nationalPhoneDigits } from "@/auth/loginIdentity";

/**
 * قواعد رمز استعادة كلمة المرور المشتركة بين الشركات والمنصة: التوليد، والبصمة،
 * وبصمة المعرّف، والوجهات الوهمية، والحدّ الأدنى لزمن الرد (spec B4–B6).
 *
 * Only `HMAC-SHA256(key, requestId || code)` ever reaches the database; the
 * key is derived with HKDF from `INTEGRATIONS_MASTER_KEY`, so a dump of the
 * tables alone neither reveals nor lets anyone brute-force a six-digit code.
 */

/** قناة إرسال الرمز. */
export type ResetChannel = "email" | "whatsapp";

/** وجهة معروضة بعد الإخفاء: القناة وشكلها المخفي فقط. */
export interface MaskedChannel {
  channel: ResetChannel;
  masked: string;
}

/** الحدّ الأدنى لزمن رد طلب الرمز بالمللي ثانية، فوق زمن نجاح المزوّد المعتاد (spec B6). */
export const RESET_RESPONSE_FLOOR_MS = 1500;

/** مدة صلاحية طلب الاستعادة لإرسال رمز إليه، بالدقائق. */
export const RESET_REQUEST_TTL_MINUTES = 30;

/** وسم اشتقاق مفتاح البصمة؛ تغييره يُبطل كل رمز قائم. */
const HKDF_INFO = "password-reset-code-v1";

/** متغير البيئة الذي يُشتق منه المفتاح (الإصدار 1 دائماً ليبقى المفتاح ثابتاً عند التدوير). */
const MASTER_KEY_ENV = "INTEGRATIONS_MASTER_KEY";

/** نطاقات شائعة تُبنى منها وجهة بريد وهمية حين لا يكون المعرّف بريداً. */
const DECOY_EMAIL_DOMAINS = ["gmail.com", "hotmail.com", "outlook.com", "yahoo.com", "icloud.com"];

/** النهايات الاصطناعية التي لا تُعدّ بريداً حقيقياً للاستعادة (spec B3). */
const SYNTHETIC_EMAIL_SUFFIXES = ["@auth.ijary.invalid", "@users.local"];

/**
 * يشتق مفتاح بصمة الرموز من المفتاح الرئيسي بـ HKDF-SHA256.
 *
 * Read at the moment of use, like `secrets.server.ts`, because env validation
 * is skipped under Vitest; a missing or malformed key throws rather than
 * hashing with an empty key.
 */
function resetCodeKey(): Buffer {
  const raw = process.env[MASTER_KEY_ENV]?.trim() ?? "";
  const master = Buffer.from(raw, "base64");
  if (master.length !== 32) {
    throw new Error(`${MASTER_KEY_ENV} must be a base64-encoded 32-byte key.`);
  }
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), HKDF_INFO, 32));
}

/**
 * يحسب HMAC-SHA256 بالمفتاح المشتق ويعيده سداسياً.
 */
function hmacHex(message: string): string {
  return createHmac("sha256", resetCodeKey()).update(message).digest("hex");
}

/**
 * يولّد رمزاً من 6 أرقام من مولّد الأرقام العشوائية الآمن.
 */
export function generateResetCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * يحسب بصمة الرمز المخزّنة: `HMAC(key, requestId || code)`.
 *
 * The request id is part of the message, so the same code issued to two
 * requests never produces the same stored value.
 */
export function hashResetCode(requestId: string, code: string): string {
  return hmacHex(`${requestId}${code}`);
}

/**
 * يطبّع المعرّف المكتوب بقواعد الدخول نفسها: بريد وباسم المستخدم بأحرف صغيرة، والجوال بأرقامه الوطنية.
 */
export function normalizeResetIdentifier(identifier: string): string {
  const value = identifier.trim();
  const kind = classifyIdentifier(value);
  if (kind === "phone") return `phone:${nationalPhoneDigits(value) ?? value}`;
  return `${kind}:${value.toLowerCase()}`;
}

/**
 * يحسب بصمة المعرّف المطبَّع ضمن نطاق (شركة وجمهور، أو المنصة).
 *
 * The scope keeps one identifier's decoy and rate-limit key distinct per
 * company and per audience; the plain identifier itself is never stored.
 */
export function hashResetIdentifier(scope: string, identifier: string): string {
  return hmacHex(`identifier:${scope}:${normalizeResetIdentifier(identifier)}`);
}

/**
 * يخبر هل البريد عنوان حقيقي يصلح لإرسال الرمز، لا عنواناً اصطناعياً لـ GoTrue.
 */
export function isDeliverableEmail(email: string | null | undefined): email is string {
  const value = email?.trim().toLowerCase() ?? "";
  if (!value.includes("@")) return false;
  return !SYNTHETIC_EMAIL_SUFFIXES.some((suffix) => value.endsWith(suffix));
}

/**
 * يبني الوجهات الوهمية لمعرّف لا يطابق حساباً، بشكل ثابت لكل معرّف (spec B4، D4).
 *
 * The channel set (email only, WhatsApp only, both) is chosen from the HMAC
 * among the channels the company has enabled, so the number of channels is
 * not a tell. When the identifier itself is an email or a phone, that
 * channel's mask is the mask of the typed value — exactly what a real account
 * would show.
 */
export function decoyChannels(
  identifierHash: string,
  identifier: string,
  enabled: readonly ResetChannel[],
): MaskedChannel[] {
  const seed = Buffer.from(hmacHex(`decoy:${identifierHash}`), "hex");
  const hasEmail = enabled.includes("email");
  const hasWhatsApp = enabled.includes("whatsapp");
  let chosen: ResetChannel[];
  if (hasEmail && hasWhatsApp) {
    chosen = [["email"], ["whatsapp"], ["email", "whatsapp"]][seed[0] % 3] as ResetChannel[];
  } else {
    chosen = hasEmail ? ["email"] : hasWhatsApp ? ["whatsapp"] : [];
  }

  const kind = classifyIdentifier(identifier);
  return chosen.map((channel) => {
    if (channel === "email") {
      const masked =
        kind === "email"
          ? maskEmail(identifier)
          : `${String.fromCharCode(97 + (seed[1] % 26))}***@${DECOY_EMAIL_DOMAINS[seed[2] % DECOY_EMAIL_DOMAINS.length]}`;
      return { channel, masked };
    }
    const masked =
      kind === "phone"
        ? maskPhone(identifier)
        : maskPhone(String(seed.readUInt16BE(3) % 10_000).padStart(4, "0"));
    return { channel, masked };
  });
}

/** أدوات الوقت القابلة للاستبدال في الاختبارات. */
export interface FloorClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** ساعة النظام الحقيقية. */
const systemClock: FloorClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * ينفّذ العملية ثم يؤخّر الرد حتى الحدّ الأدنى، نجحت أم فشلت (spec B6).
 *
 * A real send waits for the provider while a decoy does no delivery work, so
 * every request-a-code answer (real, decoy, refused) is padded to the same
 * floor. A real send slower than the floor cannot be hidden and is logged.
 */
export async function withResponseFloor<T>(
  label: string,
  run: () => Promise<T>,
  clock: FloorClock = systemClock,
  floorMs: number = RESET_RESPONSE_FLOOR_MS,
): Promise<T> {
  const started = clock.now();
  try {
    return await run();
  } finally {
    const elapsed = clock.now() - started;
    if (elapsed < floorMs) {
      await clock.sleep(floorMs - elapsed);
    } else {
      console.warn(`[password-reset] ${label} took ${elapsed} ms, above the ${floorMs} ms floor`);
    }
  }
}
