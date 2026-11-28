import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { companyClient } from "@/company/companyClient.server";
import { RESEND_WEBHOOK_SECRET_NAME } from "@/fns/emailSenderStatus";
import { respondToResendWebhook } from "@/fns/resendWebhook";
import { decodeByteaHex } from "@/gateways/connectionStore.server";
import { decryptSecret } from "@/lib/secrets.server";

const companyIdSchema = z.string().uuid();

/**
 * مدة قبول سرّ الويب هوك السابق بعد إنشاء إصدار جديد.
 *
 * Long enough for Resend's delayed bounce retries, short enough that a leaked
 * old secret stops verifying soon after the company rotates it.
 */
export const PREVIOUS_WEBHOOK_SECRET_GRACE_MS = 72 * 60 * 60 * 1000;

/**
 * أقصى عدد من الإصدارات الأقدم التي تُقرأ بحثاً عن السرّ السابق المختلف.
 *
 * Every save copies the unchanged webhook secret into a new version, so the
 * prior distinct key can sit several versions back; the cap bounds the work a
 * public, unauthenticated endpoint does per request.
 */
const WEBHOOK_SECRET_LOOKBACK = 20;

/** إصدار من سرّ الويب هوك بعد فكّ تشفيره بنجاح. */
export interface DecryptedWebhookSecret {
  version: number;
  created_at: string;
  value: string;
}

/**
 * يحدد أسرار التحقق المقبولة: الحالي دائماً، وأحدث سرّ أقدم مختلف عنه خلال مهلة السماح.
 *
 * Versions that only repeat the current value (an ordinary re-save) are
 * skipped rather than treated as the previous key, so they never retire the
 * prior distinct one. The grace window starts when the current value first
 * appeared: the oldest of the consecutive versions that hold it.
 *
 * The walk goes one version at a time and stops at the first version that is
 * missing (unreadable or absent): skipping past a gap could land on a key
 * that was retired long ago, so a gap fails closed to the current key only.
 */
export function selectVerifiableSecrets(
  rows: DecryptedWebhookSecret[],
  currentVersion: number,
  now: number,
): string[] {
  const byVersion = new Map(rows.map((row) => [row.version, row]));
  const current = byVersion.get(currentVersion);
  if (!current) return [];
  let introducedAt = current.created_at;
  let previous: DecryptedWebhookSecret | undefined;
  for (let v = currentVersion - 1; v >= 1; v -= 1) {
    const row = byVersion.get(v);
    if (!row) break;
    if (row.value !== current.value) {
      previous = row;
      break;
    }
    introducedAt = row.created_at;
  }
  const inGrace = now - Date.parse(introducedAt) < PREVIOUS_WEBHOOK_SECRET_GRACE_MS;
  return previous && inGrace ? [current.value, previous.value] : [current.value];
}

/**
 * يفكّ تشفير كل إصدار على حدة، ويتخطّى الإصدار الذي يتعذّر فكّه مع تسجيل رمز ثابت فقط.
 *
 * One unreadable old version (a retired key version, a damaged row) must not
 * take the current secret down with it. The log carries the version number
 * only: never the secret, the ciphertext, or the error text.
 */
function decryptEachVersion(
  rows: Array<{
    ciphertext: string;
    iv: string;
    auth_tag: string;
    key_version: number;
    version: number;
    created_at: string;
  }>,
): DecryptedWebhookSecret[] {
  const decrypted: DecryptedWebhookSecret[] = [];
  for (const row of rows) {
    try {
      const value = decryptSecret({
        ciphertext: decodeByteaHex(row.ciphertext),
        iv: decodeByteaHex(row.iv),
        authTag: decodeByteaHex(row.auth_tag),
        keyVersion: row.key_version,
      });
      decrypted.push({ version: row.version, created_at: row.created_at, value });
    } catch {
      console.warn("RESEND_WEBHOOK_SECRET_UNREADABLE", { version: row.version });
    }
  }
  return decrypted;
}

/**
 * يقرأ سرّ توقيع ويب هوك Resend الخاص بالشركة (الإصدار الحالي والسابق المختلف) من `company_secrets`.
 *
 * D14: does not require `is_enabled = true` and also accepts the previous
 * distinct secret, so delayed bounces from messages sent just before
 * switching options or rotating the secret still verify and land; the old
 * secret is accepted only within `PREVIOUS_WEBHOOK_SECRET_GRACE_MS`.
 */
async function readCompanyWebhookSecrets(companyId: string): Promise<string[]> {
  const db = companyClient(companyId, { allowSuspended: true });

  const provider = await db
    .from("provider_configs")
    .select("id, secrets_version")
    .eq("provider", "resend")
    .maybeSingle();
  if (provider.error) throw new Error(`provider_configs read failed: ${provider.error.message}`);
  if (!provider.data || (provider.data.secrets_version ?? 0) <= 0) return [];

  const currentVersion = provider.data.secrets_version;
  const versions: number[] = [];
  for (let v = currentVersion; v >= 1 && versions.length < WEBHOOK_SECRET_LOOKBACK; v -= 1) {
    versions.push(v);
  }

  const secrets = await db
    .from("company_secrets")
    .select("ciphertext, iv, auth_tag, key_version, version, created_at")
    .eq("owner_kind", "email")
    .eq("owner_id", provider.data.id)
    .eq("name", RESEND_WEBHOOK_SECRET_NAME)
    .in("version", versions);
  if (secrets.error) throw new Error(`company secret read failed: ${secrets.error.message}`);

  return selectVerifiableSecrets(
    decryptEachVersion(secrets.data ?? []),
    currentVersion,
    Date.now(),
  );
}

/**
 * يستقبل أحداث تسليم البريد لمُرسّل شركة اختارته لنفسها.
 *
 * The company comes from the URL, never from the payload: a payload is the
 * sender's to write, and one company must never be able to move another
 * company's notification by naming it in the body.
 */
export async function handleCompanyResendWebhook(
  request: Request,
  companyId: string,
): Promise<Response> {
  const parsed = companyIdSchema.safeParse(companyId);
  if (!parsed.success) {
    return Response.json({ error: "Not found." }, { status: 404 });
  }

  const secrets = await readCompanyWebhookSecrets(parsed.data);
  if (!secrets.length) {
    // The endpoint exists for every company, but a company without its own
    // sender has no secret to verify with; answering 503 says the endpoint is
    // not configured here rather than that the request was wrong.
    return Response.json({ error: "Webhook secret is not configured." }, { status: 503 });
  }

  return respondToResendWebhook(request, {
    kind: "company",
    companyId: parsed.data,
    secret: secrets,
  });
}

export const Route = createFileRoute("/api/public/webhooks/resend/$companyId")({
  server: {
    handlers: {
      POST: ({ request, params }) => handleCompanyResendWebhook(request, params.companyId),
    },
  },
});
