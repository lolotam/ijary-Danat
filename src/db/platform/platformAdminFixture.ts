import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

/**
 * ينشئ مشرف منصة حقيقياً للاختبار: مستخدم في `auth.users` بلا ملف شركة، وصفه في `platform_admins`.
 *
 * The lifecycle functions of migration 346 refuse an actor without an active
 * `platform_admins` row, so a test that wants them to succeed needs a real
 * super admin rather than a company user's id. `isActive: false` gives the
 * deactivated admin those functions must also refuse.
 */
export async function seedPlatformAdmin(
  client: PoolClient,
  options: { isActive?: boolean } = {},
): Promise<string> {
  const userId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2,
             '{"is_platform_admin":"true"}'::jsonb)`,
    [userId, `platform-${userId.slice(0, 8)}@example.test`],
  );
  await client.query(
    `insert into public.platform_admins (user_id, full_name, is_active) values ($1, $2, $3)`,
    [userId, `Platform Admin ${userId.slice(0, 8)}`, options.isActive ?? true],
  );
  return userId;
}
