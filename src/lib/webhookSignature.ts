/**
 * أوّليات التحقق من تواقيع الويب هوك، مشتركة بين ماي فاتورة وResend.
 *
 * Both providers sign with HMAC-SHA256 and compare base64, and they differ only
 * in *what* they sign — MyFatoorah a canonical `key=value` string, Resend the
 * raw body prefixed with the delivery id and timestamp. Keeping one copy of the
 * primitives means a fix to the comparison (a timing leak, an encoding bug)
 * cannot land in one endpoint and be forgotten in the other.
 */

/**
 * يوقّع نصًّا بمفتاح ثنائي ويعيد الناتج بترميز base64.
 */
export async function hmacBase64(keyBytes: Uint8Array, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)),
  );
  return btoa(String.fromCharCode(...signed));
}

/**
 * يقارن نصّين بزمن ثابت لا يتسرّب منه موضع أول اختلاف.
 *
 * A plain `===` returns as soon as two characters differ, and that timing is
 * enough to recover a signature byte by byte without ever knowing the secret.
 */
export function constantTimeEquals(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * يفكّ ترميز base64 إلى بايتات، ويعيد null إن كان النص غير صالح.
 *
 * Accepts the base64url alphabet too, and pads a string that arrived unpadded —
 * `atob` rejects both, and secrets are copied out of dashboards by hand.
 */
export function decodeBase64(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * يستخرج بايتات مفتاح توقيع Svix (Resend) من السرّ كما حُفظ، أو null إن كان غير صالح.
 *
 * `replace`, not `split("_")[1]`: a secret whose base64 body contained an
 * underscore would be silently truncated to a prefix, and every signature
 * would then mismatch for a reason no log line would explain. The verifier and
 * the rotation check both read the key through here, so a `whsec_` prefix or a
 * base64url spelling never counts as a different key.
 */
export function svixSigningKey(secret: string): Uint8Array | null {
  const bytes = decodeBase64(secret.replace(/^whsec_/, ""));
  return bytes?.length ? bytes : null;
}

/**
 * هل يحمل السرّان مفتاح التوقيع نفسه بعد فكّ ترميزهما؟
 *
 * Two secrets that do not decode are compared as typed, so an unreadable value
 * that the user replaced still counts as a change.
 */
export function sameSvixSigningKey(left: string, right: string): boolean {
  const a = svixSigningKey(left);
  const b = svixSigningKey(right);
  if (!a || !b) return left === right;
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
