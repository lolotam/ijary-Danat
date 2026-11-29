import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

/**
 * ينشئ مستخدماً في `auth.users` بلا صف في `profiles`.
 *
 * A super admin is a GoTrue user with no company profile (research R16), and
 * `handle_new_user()` skips the profile when `is_platform_admin` is set in the
 * raw metadata — which is what keeps `profiles.company_id` filled.
 */
export async function seedAuthUser(client: PoolClient): Promise<string> {
  const userId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2,
             '{"is_platform_admin":"true"}'::jsonb)`,
    [userId, `platform-${userId.slice(0, 8)}@example.test`],
  );
  return userId;
}

/**
 * ينتحل دور مستخدم مصادق عليه مع ادعاء العامل الثاني.
 *
 * `actAs` in testDb.ts cannot carry the `aal` claim, and the second factor is
 * half of what `is_platform_admin()` checks. The claim blob is what both the
 * test database and production read.
 */
export async function actAsUserWithAal(
  client: PoolClient,
  userId: string,
  aal: string | null,
): Promise<void> {
  const claims = JSON.stringify({
    sub: userId,
    role: "authenticated",
    ...(aal ? { aal } : {}),
  });
  await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
  await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
  await client.query("select set_config('request.jwt.claim.role', $1, true)", ["authenticated"]);
  await client.query("select set_config('role', $1, true)", ["authenticated"]);
}
