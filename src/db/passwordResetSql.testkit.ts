import type { PoolClient } from "pg";

import { runAsCompanyService } from "@/db/isolation/twoCompanies";
import { actAs, actAsSuperuser } from "@/db/testDb";

/** نتيجة دوال الاستهلاك الذرّي: الحالة، ومعرّفا المستخدم والمحاولة عند النجاح فقط. */
export interface ConsumeResult {
  status: string;
  user_id: string | null;
  attempt_id: string | null;
}

/** نتيجة استهلاك رابط البريد: نتيجة الاستهلاك ومعرّف الرابط عند النجاح. */
export interface TokenConsumeResult extends ConsumeResult {
  token_id: string | null;
}

/** نتيجة رفض لا تكشف مستخدماً ولا محاولة. */
export const NO_ATTEMPT = { user_id: null, attempt_id: null } as const;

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
 * يستدعي دالة التحقق الذرّي بدور `company_service` للشركة المعطاة، مع عنوان IP
 * اختياري يُكتب في تدقيق القفل.
 */
export async function consumeAs(
  client: PoolClient,
  companyId: string,
  id: string,
  hash: string,
  clientIp: string | null = null,
): Promise<ConsumeResult> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<ConsumeResult>(
      `select * from public.consume_password_reset_code($1, $2, $3)`,
      [id, hash, clientIp],
    );
    return rows[0];
  });
}

/**
 * يستهلك رابط الاستعادة بتجزئته بدور `company_service` ويعيد النتيجة كاملة.
 */
export async function consumeTokenAs(
  client: PoolClient,
  companyId: string,
  tokenHash: string,
): Promise<TokenConsumeResult> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<TokenConsumeResult>(
      `select * from public.consume_password_reset_token($1)`,
      [tokenHash],
    );
    return rows[0];
  });
}

/**
 * يحرّر حجز «قيد التنفيذ» باسم محاولته بدور `company_service`، ويعيد هل كان لها.
 */
export async function releaseAs(
  client: PoolClient,
  companyId: string,
  userId: string,
  attemptId: string | null,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ released: boolean }>(
      `select public.release_password_reset_inflight($1, $2) as released`,
      [userId, attemptId],
    );
    return rows[0].released;
  });
}

/**
 * يحجز كتابة كلمة مرور لمستخدم الشركة بدور `company_service`، ويعيد معرّف المحاولة أو null.
 */
export async function reserveWriteAs(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<string | null> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ attempt: string | null }>(
      `select public.reserve_password_write($1) as attempt`,
      [userId],
    );
    return rows[0].attempt;
  });
}

/**
 * يصدر تصريح كتابة كلمة المرور لمحاولة بدور `company_service`، ويعيد هل صدر.
 */
export async function permitAs(
  client: PoolClient,
  companyId: string,
  userId: string,
  attemptId: string | null,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ permitted: boolean }>(
      `select public.issue_password_write_permit($1, $2) as permitted`,
      [userId, attemptId],
    );
    return rows[0].permitted;
  });
}

/**
 * يحجز كتابة لمستخدم الشركة ثم يصدر تصريحها، كما يفعل الخادم قبيل GoTrue، ويعيد المحاولة.
 */
export async function reserveAndPermitAs(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<string> {
  const attempt = await reserveWriteAs(client, companyId, userId);
  if (!attempt || !(await permitAs(client, companyId, userId, attempt))) {
    throw new Error("reserve or permit refused");
  }
  return attempt;
}

/**
 * يسجّل نتيجة غامضة لمحاولة بدور `company_service`، ويعيد هل سُجّل الانتظار.
 */
export async function recordAmbiguousAs(
  client: PoolClient,
  companyId: string,
  userId: string,
  attemptId: string | null,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ held: boolean }>(
      `select public.record_password_reset_ambiguous($1, $2) as held`,
      [userId, attemptId],
    );
    return rows[0].held;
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

/**
 * ينفّذ استعلاماً واحداً بدور `service_role` ويعيد الصف الأول، ثم يعود إلى Superuser.
 */
export async function asServiceRole<T>(
  client: PoolClient,
  sql: string,
  params: unknown[],
): Promise<T> {
  await actAs(client, "service_role");
  try {
    const { rows } = await client.query(sql, params);
    return rows[0] as T;
  } finally {
    await actAsSuperuser(client);
  }
}

/**
 * يحجز كتابة كلمة مرور مشرف المنصة بدور `service_role`، ويعيد المحاولة أو null.
 */
export async function reservePlatformAs(
  client: PoolClient,
  userId: string,
): Promise<string | null> {
  const row = await asServiceRole<{ attempt: string | null }>(
    client,
    `select public.reserve_platform_password_write($1) as attempt`,
    [userId],
  );
  return row.attempt;
}

/**
 * ينشئ رمز استعادة على جانب المنصة بصفة Superuser ويعيد معرّفه.
 */
export async function insertPlatformCode(client: PoolClient, userId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.platform_password_reset_codes
       (user_id, identifier_hash, code_hash, expires_at)
     values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
    [userId],
  );
  return rows[0].id;
}

/**
 * يستهلك رمز المنصة بدور `service_role` ويعيد الحالة ومعرّف المحاولة.
 */
export async function consumePlatformAs(
  client: PoolClient,
  id: string,
  hash: string,
  clientIp: string | null = null,
): Promise<{ status: string; attempt_id: string | null }> {
  return asServiceRole(
    client,
    `select * from public.consume_platform_password_reset_code($1, $2, $3)`,
    [id, hash, clientIp],
  );
}
