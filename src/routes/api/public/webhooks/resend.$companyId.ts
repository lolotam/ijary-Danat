import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { companyClient } from "@/company/companyClient.server";
import { RESEND_WEBHOOK_SECRET_NAME } from "@/fns/emailSenderStatus";
import { respondToResendWebhook } from "@/fns/resendWebhook";
import { decodeByteaHex } from "@/gateways/connectionStore.server";
import { decryptSecret } from "@/lib/secrets.server";

const companyIdSchema = z.string().uuid();

/**
 * يقرأ سرّ توقيع ويب هوك Resend الخاص بالشركة (الإصدار الحالي والسابق) من `company_secrets`.
 *
 * D14: does not require `is_enabled = true` and reads both `secrets_version`
 * and `secrets_version - 1` so delayed bounces from messages sent just before
 * switching options or rotating the secret still verify and land.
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
  const versions = currentVersion > 1 ? [currentVersion, currentVersion - 1] : [currentVersion];

  const secrets = await db
    .from("company_secrets")
    .select("ciphertext, iv, auth_tag, key_version, version")
    .eq("owner_kind", "email")
    .eq("owner_id", provider.data.id)
    .eq("name", RESEND_WEBHOOK_SECRET_NAME)
    .in("version", versions);
  if (secrets.error) throw new Error(`company secret read failed: ${secrets.error.message}`);

  const rows = [...(secrets.data ?? [])].sort((a, b) => b.version - a.version);
  return rows.map((row) =>
    decryptSecret({
      ciphertext: decodeByteaHex(row.ciphertext),
      iv: decodeByteaHex(row.iv),
      authTag: decodeByteaHex(row.auth_tag),
      keyVersion: row.key_version,
    }),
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
