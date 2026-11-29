// Server-only Supabase admin client. Uses service_role — never import from
// browser-reachable modules. The `.server.ts` extension enforces the boundary.
import { createClient } from "@supabase/supabase-js";

import type { Database } from "./database.types";

// SELF_* aliases exist because Lovable reserves the `SUPABASE_` prefix on its
// preview environment; production/Dokploy uses the plain names.
const url = process.env.SUPABASE_URL || process.env.SELF_SUPABASE_URL;
// The import of this module is what the platform allow-list guards; reading the
// key here is the one place outside src/platform/ that must.
const serviceRoleKey =
  // eslint-disable-next-line no-restricted-syntax
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SELF_SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceRoleKey) {
  console.warn("[supabase/client.server] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
}

export const supabaseAdmin = createClient<Database>(
  url ?? "http://localhost:54321",
  serviceRoleKey ?? "service-role-key",
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  },
);

/**
 * ينشئ عميل تخزين بدور `service_role` يرسل طلباته عبر `fetch` المعطاة.
 *
 * The company deletion bounds every storage request of one attempt by its
 * cleanup budget. `remove` in @supabase/storage-js 2.117 takes no abort
 * signal (only `list` and the download calls do), so the bound has to sit in
 * the client's fetch: supabase-js hands `global.fetch` to its StorageClient.
 */
export function createServiceStorageClient(fetchImpl: typeof fetch) {
  return createClient<Database>(
    url ?? "http://localhost:54321",
    serviceRoleKey ?? "service-role-key",
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: fetchImpl },
    },
  ).storage;
}
