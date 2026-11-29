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

/** إصدار من سرّ الويب هوك بعد فكّ تشفيره بنجاح. */
export interface DecryptedWebhookSecret {
  version: number;
  value: string;
}

/** ما سجّله صف المزوّد عن آخر تغيير فعلي لمفتاح توقيع الويب هوك. */
export interface WebhookRotation {
  currentVersion: number;
  previousVersion: number | null;
  rotatedAt: string | null;
}

/**
 * يعيد إصدار السرّ السابق إن كان تغيير المفتاح ما زال داخل مهلة السماح، وإلا null.
 */
function previousVersionInGrace(rotation: WebhookRotation, now: number): number | null {
  if (rotation.previousVersion === null || rotation.rotatedAt === null) return null;
  const inGrace = now - Date.parse(rotation.rotatedAt) < PREVIOUS_WEBHOOK_SECRET_GRACE_MS;
  return inGrace ? rotation.previousVersion : null;
}

/**
 * يحدد أسرار التحقق المقبولة: الحالي دائماً، والسابق المسجَّل خلال مهلة السماح فقط.
 *
 * The previous key is the one `save_company_email_settings` recorded when the
 * signing key last really changed, not something reconstructed from the
 * version history: every save copies the unchanged key into a new version, so
 * a walk could not tell a re-save from a rotation. An unreadable or missing
 * previous version leaves the current key alone; a missing current key
 * accepts nothing.
 */
export function selectVerifiableSecrets(
  rows: DecryptedWebhookSecret[],
  rotation: WebhookRotation,
  now: number,
): string[] {
  const byVersion = new Map(rows.map((row) => [row.version, row.value]));
  const current = byVersion.get(rotation.currentVersion);
  if (current === undefined) return [];
  const previousVersion = previousVersionInGrace(rotation, now);
  const previous = previousVersion === null ? undefined : byVersion.get(previousVersion);
  return previous === undefined ? [current] : [current, previous];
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
      decrypted.push({ version: row.version, value });
    } catch {
      console.warn("RESEND_WEBHOOK_SECRET_UNREADABLE", { version: row.version });
    }
  }
  return decrypted;
}

/**
 * يقرأ سرّ توقيع ويب هوك Resend الخاص بالشركة (الحالي، والسابق المسجَّل) من `company_secrets`.
 *
 * D14: does not require `is_enabled = true` and also accepts the previous
 * signing key, so delayed bounces from messages sent just before switching
 * options or rotating the secret still verify and land; the old key is read
 * only while `PREVIOUS_WEBHOOK_SECRET_GRACE_MS` since the rotation lasts.
 */
async function readCompanyWebhookSecrets(companyId: string): Promise<string[]> {
  const db = companyClient(companyId, { allowSuspended: true });

  const provider = await db
    .from("provider_configs")
    .select("id, secrets_version, webhook_previous_secret_version, webhook_secret_rotated_at")
    .eq("provider", "resend")
    .maybeSingle();
  if (provider.error) throw new Error(`provider_configs read failed: ${provider.error.message}`);
  if (!provider.data || (provider.data.secrets_version ?? 0) <= 0) return [];

  const now = Date.now();
  const rotation: WebhookRotation = {
    currentVersion: provider.data.secrets_version,
    previousVersion: provider.data.webhook_previous_secret_version ?? null,
    rotatedAt: provider.data.webhook_secret_rotated_at ?? null,
  };
  const previousVersion = previousVersionInGrace(rotation, now);
  const versions =
    previousVersion === null
      ? [rotation.currentVersion]
      : [rotation.currentVersion, previousVersion];

  const secrets = await db
    .from("company_secrets")
    .select("ciphertext, iv, auth_tag, key_version, version")
    .eq("owner_kind", "email")
    .eq("owner_id", provider.data.id)
    .eq("name", RESEND_WEBHOOK_SECRET_NAME)
    .in("version", versions);
  if (secrets.error) throw new Error(`company secret read failed: ${secrets.error.message}`);

  return selectVerifiableSecrets(decryptEachVersion(secrets.data ?? []), rotation, now);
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
