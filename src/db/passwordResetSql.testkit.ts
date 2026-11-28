import type { PoolClient } from "pg";

import { runAsCompanyService } from "@/db/isolation/twoCompanies";

/** نتيجة دوال الاستهلاك الذرّي: الحالة ومعرّف المستخدم عند النجاح فقط. */
export interface ConsumeResult {
  status: string;
  user_id: string | null;
}

/**
 * ينشئ طلب رمز استعادة لشركة بصفة Superuser ويعيد معرّفه.
 *
 * Inserted outside any company context so each test controls the row's state
 * (expiry, hash, attempts) directly instead of going through the app.
 */
export async function insertCode(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  overrides: { codeHash?: string | null; expiresAt?: string; attempts?: number } = {},
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.password_reset_codes
       (company_id, user_id, audience, identifier_hash, channel, code_hash, attempts, expires_at)
     values ($1, $2, 'staff', 'ih', 'email', $3, $4, coalesce($5::timestamptz, now() + interval '10 minutes'))
     returning id`,
    [
      companyId,
      userId,
      overrides.codeHash === undefined ? "good-hash" : overrides.codeHash,
      overrides.attempts ?? 0,
      overrides.expiresAt ?? null,
    ],
  );
  return rows[0].id;
}

/**
 * يستدعي دالة التحقق الذرّي بدور `company_service` للشركة المعطاة.
 */
export async function consumeAs(
  client: PoolClient,
  companyId: string,
  id: string,
  hash: string,
): Promise<ConsumeResult> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<ConsumeResult>(
      `select * from public.consume_password_reset_code($1, $2)`,
      [id, hash],
    );
    return rows[0];
  });
}

/**
 * ينشئ رابط استعادة بالبريد (جدول migration 314) بصفة Superuser ويعيد معرّفه.
 */
export async function insertToken(
  client: PoolClient,
  companyId: string,
  userId: string,
  tokenHash: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.password_reset_tokens (company_id, user_id, token_hash, expires_at)
     values ($1, $2, $3, now() + interval '1 hour')
     returning id`,
    [companyId, userId, tokenHash],
  );
  return rows[0].id;
}

/**
 * يضيف المستخدم إلى قائمة مشرفي المنصة النشطين بصفة Superuser.
 *
 * The platform consume rechecks the roster, so a code only verifies for an
 * active super admin.
 */
export async function addPlatformAdmin(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `insert into public.platform_admins (user_id, full_name, is_active) values ($1, 'Owner', true)`,
    [userId],
  );
}
