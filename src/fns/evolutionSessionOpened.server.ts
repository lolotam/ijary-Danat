import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/integrations/supabase/database.types";
import { enqueueJob } from "@/jobs/enqueue";

/** مزوّدو واتساب الذين لا يُفعَّل معهم Evolution تلقائيًا؛ القرار هنا للمستخدم. */
const OTHER_WHATSAPP_PROVIDERS = ["whatsapp_cloud_api", "twilio", "postora"] as const;

/**
 * يفعّل مزوّد evolution_api للشركة عند اقتران رمز QR، ما لم يكن مزوّد واتساب آخر مفعّلًا.
 *
 * The disconnect alert and the inbox both read `is_enabled` on this row, so a
 * company that paired by QR but never opened the providers screen got neither
 * (2026-11-29, company danat-future). Another enabled WhatsApp provider is the
 * company's own choice and is left alone; the mutual-exclusivity trigger would
 * otherwise switch it off behind their back.
 */
export async function enableEvolutionProviderIfFree(
  db: SupabaseClient<Database>,
  companyId: string,
): Promise<void> {
  const others = await db
    .from("provider_configs")
    .select("provider")
    .eq("company_id", companyId)
    .eq("is_enabled", true)
    .in("provider", [...OTHER_WHATSAPP_PROVIDERS]);
  if (others.error) throw new Error(others.error.message);
  if ((others.data ?? []).length > 0) return;

  const result = await db
    .from("provider_configs")
    .update({ is_enabled: true })
    .eq("company_id", companyId)
    .eq("provider", "evolution_api")
    .eq("is_enabled", false);
  if (result.error) throw new Error(result.error.message);
}

/**
 * يحجز مزامنة سجل المحادثات بعد كل اقتران جديد لتُستورد الرسائل التي فاتت أثناء الانقطاع.
 *
 * The ingest RPC dedupes on message_id, so the sweep after a rescan adds only
 * the messages the inbox does not have yet; it never wipes or re-imports a
 * chat. Evolution can report `open` more than once for one pairing, so the
 * dedupe key buckets the request by minute: one pairing, one job.
 */
export async function queueHistorySyncAfterPairing(
  db: SupabaseClient<Database>,
  connectionId: string,
  now: Date = new Date(),
): Promise<void> {
  const minute = now.toISOString().slice(0, 16);
  await enqueueJob(
    db,
    "whatsapp.history.sync",
    { connectionId },
    { dedupeKey: `whatsapp.history.sync:${connectionId}:paired:${minute}` },
  );
}
