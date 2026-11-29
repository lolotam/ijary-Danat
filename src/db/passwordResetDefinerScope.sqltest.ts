import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { addPlatformAdmin, reserveWriteAs } from "@/db/passwordResetSql.testkit";
import { actAs, actAsSuperuser, closePool, withRollback } from "@/db/testDb";

/**
 * توقيعات الدوال بعد إسقاط القديمة، وحصر دوال المنصة المتاحة لـ`company_service` في ملفات
 * شركته، ووسم التغيير الإجباري مع التصريح، واسترداد حصة واتساب لشهرها (migrations 345
 * و348-350).
 */

afterAll(closePool);

/** الدوال التي غيّرت توقيعها أثناء التطوير: لكل اسم صف واحد في `pg_proc`. */
const RESHAPED_FUNCTIONS = [
  "lock_password_reset_user",
  "password_reset_held",
  "release_password_reset_inflight",
  "record_password_reset_ambiguous",
  "consume_password_reset_code",
  "unconsume_password_reset_code",
  "consume_platform_password_reset_code",
  "unconsume_platform_password_reset_code",
  "record_platform_password_reset_ambiguous",
  "unconsume_password_reset_token",
  "finalize_password_reset",
  "revoke_password_reset_credentials",
  "issue_password_write_permit",
  "refund_whatsapp_quota",
] as const;

/** دوال أُزيلت كلياً في المسودات اللاحقة. */
const REMOVED_FUNCTIONS = [
  "guard_password_reset_request",
  "record_password_reset_success",
  "record_platform_password_reset_success",
] as const;

/**
 * ينشئ مستخدم GoTrue مشرفاً للمنصة بلا ملف في أي شركة، ويعيد معرّفه.
 */
async function seedSuperAdminOnly(client: PoolClient): Promise<string> {
  const userId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [userId, `${userId}@example.test`],
  );
  await addPlatformAdmin(client, userId);
  return userId;
}

/**
 * يضع حجز كتابة حيّاً على جانب المنصة للمستخدم، بصفة Superuser.
 */
async function holdPlatformReservation(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `insert into public.platform_password_reset_inflight (user_id, owner_id, reserved_until)
     values ($1, gen_random_uuid(), clock_timestamp() + interval '1 minute')`,
    [userId],
  );
}

/**
 * ينشئ رمز استعادة مفتوحاً على جانب المنصة بصفة Superuser ويعيد معرّفه.
 */
async function insertPlatformCode(client: PoolClient, userId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.platform_password_reset_codes
       (user_id, identifier_hash, code_hash, expires_at)
     values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
    [userId],
  );
  return rows[0].id;
}

/**
 * يقرأ هل ما زال رمز المنصة مفتوحاً (غير مستهلك).
 */
async function platformCodeOpen(client: PoolClient, id: string): Promise<boolean> {
  const { rows } = await client.query<{ open: boolean }>(
    `select consumed_at is null as open from public.platform_password_reset_codes where id = $1`,
    [id],
  );
  return rows[0].open;
}

/**
 * يسأل `platform_password_write_busy` ثم يغلق رموز المنصة للمستخدم، بدور `company_service`.
 */
async function probeAndCloseAs(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ busy: boolean }>(
      `select public.platform_password_write_busy($1) as busy`,
      [userId],
    );
    await client.query(`select public.close_open_platform_password_reset_codes($1)`, [userId]);
    return rows[0].busy;
  });
}

describe("superseded signatures are dropped (348-350)", () => {
  test("each reshaped function has exactly one signature, and removed ones none", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ proname: string; n: number }>(
        `select p.proname, count(*)::int as n
           from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
          where ns.nspname = 'public' and p.proname = any($1)
          group by p.proname`,
        [[...RESHAPED_FUNCTIONS, ...REMOVED_FUNCTIONS]],
      );
      const counts = Object.fromEntries(rows.map((row) => [row.proname, row.n]));

      for (const name of RESHAPED_FUNCTIONS) expect(counts[name], name).toBe(1);
      for (const name of REMOVED_FUNCTIONS) expect(counts[name], name).toBeUndefined();
    });
  });
});

describe("platform recovery helpers reach only the caller's own profiles (349)", () => {
  test("company A can neither probe nor close a super admin's platform recovery", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const admin = await seedSuperAdminOnly(client);
      const code = await insertPlatformCode(client, admin);
      await holdPlatformReservation(client, admin);

      expect(await probeAndCloseAs(client, A.id, admin)).toBe(false);
      expect(await platformCodeOpen(client, code)).toBe(true);
    });
  });

  test("company A can neither probe nor close company B's user who is also a super admin", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const user = B.users.admin.id;
      await addPlatformAdmin(client, user);
      const code = await insertPlatformCode(client, user);
      await holdPlatformReservation(client, user);

      expect(await probeAndCloseAs(client, A.id, user)).toBe(false);
      expect(await platformCodeOpen(client, code)).toBe(true);
    });
  });

  test("its own profile who is also a super admin still sees the platform write", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const code = await insertPlatformCode(client, user);
      await holdPlatformReservation(client, user);

      expect(await reserveWriteAs(client, A.id, user)).toBeNull();
      expect(await probeAndCloseAs(client, A.id, user)).toBe(true);
      expect(await platformCodeOpen(client, code)).toBe(false);
    });
  });
});

describe("the super admin reset's forced change rides on the permit (350)", () => {
  /**
   * يصدر تصريحاً بدور `service_role` باسم الشركة مع وسم التغيير الإجباري، ويعيد هل صدر.
   */
  async function permitWithFlag(
    client: PoolClient,
    companyId: string,
    userId: string,
    attemptId: string | null,
  ): Promise<boolean> {
    await actAs(client, "service_role");
    try {
      const { rows } = await client.query<{ permitted: boolean }>(
        `select public.issue_password_write_permit($1, $2, $3, true) as permitted`,
        [userId, attemptId, companyId],
      );
      return rows[0].permitted;
    } finally {
      await actAsSuperuser(client);
    }
  }

  /**
   * يقرأ وسم التغيير الإجباري لملف المستخدم.
   */
  async function mustChange(client: PoolClient, userId: string): Promise<boolean> {
    const { rows } = await client.query<{ flag: boolean }>(
      `select must_change_password as flag from public.profiles where id = $1`,
      [userId],
    );
    return rows[0].flag;
  }

  test("sets the flag for the attempt that owns the reservation", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await client.query(`update public.profiles set must_change_password = false where id = $1`, [
        user,
      ]);
      const attempt = await reserveWriteAs(client, A.id, user);

      expect(await permitWithFlag(client, A.id, user, attempt)).toBe(true);
      expect(await mustChange(client, user)).toBe(true);
    });
  });

  test("leaves the flag alone for an attempt that lost its reservation", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await client.query(`update public.profiles set must_change_password = false where id = $1`, [
        user,
      ]);

      expect(await permitWithFlag(client, A.id, user, randomUUID())).toBe(false);
      expect(await mustChange(client, user)).toBe(false);
    });
  });
});

describe("a WhatsApp reservation is handed back to the month it was charged to (345)", () => {
  test("a refund after midnight names the charged month and never drops below zero", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await client.query(
        `insert into public.company_usage_monthly (company_id, month, whatsapp_sent)
         values ($1, '2026-10-01', 1), ($1, '2026-11-01', 1)`,
        [A.id],
      );

      await runAsCompanyService(client, A.id, async () => {
        await client.query(`select public.refund_whatsapp_quota('2026-10-01')`);
        await client.query(`select public.refund_whatsapp_quota('2026-10-01')`);
      });

      const { rows } = await client.query<{ month: string; sent: number }>(
        `select to_char(month, 'YYYY-MM-DD') as month, whatsapp_sent as sent
           from public.company_usage_monthly where company_id = $1 order by month`,
        [A.id],
      );
      expect(rows).toEqual([
        { month: "2026-10-01", sent: 0 },
        { month: "2026-11-01", sent: 1 },
      ]);
    });
  });

  test("the reservation returns the month it charged", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);

      const charged = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ month: string }>(
          `select to_char(public.reserve_reset_whatsapp_quota(), 'YYYY-MM-DD') as month`,
        );
        return rows[0].month;
      });

      const { rows } = await client.query<{ month: string }>(
        `select to_char(month, 'YYYY-MM-DD') as month from public.company_usage_monthly
          where company_id = $1 and whatsapp_sent = 1`,
        [A.id],
      );
      expect(rows).toEqual([{ month: charged }]);
    });
  });
});
