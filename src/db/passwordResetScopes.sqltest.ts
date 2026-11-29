import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  addPlatformAdmin,
  consumeAs,
  consumeTokenAs,
  insertCode,
  insertToken,
  permitAs,
  reserveAndPermitAs,
  reserveWriteAs,
} from "@/db/passwordResetSql.testkit";
import { actAs, actAsSuperuser, captureRaise, closePool, getPool, withRollback } from "@/db/testDb";

/**
 * حجز واحد لكل مستخدم عبر الشركة والمنصة، والتصريح المتأخر المربوط بالمحاولة، وإعادة الفتح
 * ووسم التغيير الإجباري لصاحب الحجز وحده، وبقاء القفل حين يفشل تدقيقه (migrations 348-351).
 */

afterAll(closePool);

const NOT_PERMITTED = "PASSWORD_WRITE_NOT_PERMITTED";

/**
 * ينفّذ استعلاماً واحداً بدور `service_role` ويعيد الصف الأول، ثم يعود إلى Superuser.
 */
async function asServiceRole<T>(client: PoolClient, sql: string, params: unknown[]): Promise<T> {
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
async function reservePlatformAs(client: PoolClient, userId: string): Promise<string | null> {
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
 * ينتظر حتى يظهر اتصال الكاتب في `pg_stat_activity` منتظراً قفلاً، أو يرمي بعد 5 ثوانٍ.
 *
 * Polled on its own connection, so the test proves the writer really queued
 * behind the reservation row lock before the permit lapses.
 */
async function waitUntilBlocked(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await getPool().query<{ waiting: boolean }>(
      `select coalesce(bool_or(wait_event_type = 'Lock'), false) as waiting
         from pg_stat_activity where pid = $1`,
      [pid],
    );
    if (rows[0].waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("writer never waited on the row lock");
}

/**
 * يستهلك رمز المنصة بدور `service_role` ويعيد الحالة ومعرّف المحاولة.
 */
async function consumePlatformAs(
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

/**
 * يُنهي كل حجوزات المستخدم زمنياً في الجانبين، كأن الخادم مات قبل أن يحرّرها.
 */
async function expireAllReservations(client: PoolClient, userId: string): Promise<void> {
  for (const table of ["password_reset_inflight", "platform_password_reset_inflight"]) {
    await client.query(
      `update public.${table}
          set reserved_until = now() - interval '1 second',
              write_permit_until = null
        where user_id = $1`,
      [userId],
    );
  }
}

/**
 * يغيّر كلمة مرور المستخدم في `auth.users` كما يفعل GoTrue، ويعيد رسالة الخطأ أو null.
 */
async function writePassword(client: PoolClient, userId: string, hash: string) {
  return captureRaise(client, () =>
    client.query(`update auth.users set encrypted_password = $2 where id = $1`, [userId, hash]),
  );
}

/**
 * يجعل كل إدراج في جدول التدقيق المعطى يفشل، داخل معاملة الاختبار وحدها.
 */
async function failInserts(client: PoolClient, table: string): Promise<void> {
  await client.query(`
    create or replace function public.test_fail_insert() returns trigger
    language plpgsql as $$ begin raise exception 'audit store down'; end; $$`);
  await client.query(
    `create trigger test_fail_insert before insert on public.${table}
       for each row execute function public.test_fail_insert()`,
  );
}

describe("one reservation per GoTrue user across company and platform (348/349)", () => {
  test("a company write in flight refuses the platform reserve and consume", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const code = await insertPlatformCode(client, user);

      expect(await reserveWriteAs(client, A.id, user)).not.toBeNull();
      expect(await reservePlatformAs(client, user)).toBeNull();
      expect((await consumePlatformAs(client, code, "good-hash")).status).toBe("held");
    });
  });

  test("a platform write in flight refuses the company reserve and consume", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const code = await insertCode(client, A.id, user);

      expect(await reservePlatformAs(client, user)).not.toBeNull();
      expect(await reserveWriteAs(client, A.id, user)).toBeNull();
      expect((await consumeAs(client, A.id, code, "good-hash")).status).toBe("held");
    });
  });
});

describe("the late write permit is bound to the attempt (350/351)", () => {
  test("an attempt whose reservation was taken over gets no permit; the newer one does", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const first = await reserveWriteAs(client, A.id, user);
      await expireAllReservations(client, user);
      const second = await reserveWriteAs(client, A.id, user);

      expect(await permitAs(client, A.id, user, first)).toBe(false);
      expect(await writePassword(client, user, "stale-hash")).toContain(NOT_PERMITTED);
      expect(await permitAs(client, A.id, user, second)).toBe(true);
    });
  });

  test("an expired reservation gets no permit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveWriteAs(client, A.id, user);
      await expireAllReservations(client, user);

      expect(await permitAs(client, A.id, user, attempt)).toBe(false);
    });
  });

  test("the permit closes the user's open link, company code and platform code before the write", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await insertToken(client, A.id, user, "token-before-permit");
      const companyCode = await insertCode(client, A.id, user);
      const platformCode = await insertPlatformCode(client, user);
      const attempt = await reserveWriteAs(client, A.id, user);
      expect(await permitAs(client, A.id, user, attempt)).toBe(true);

      // clock_timestamp(): the close stamps the link's expiry inside this
      // still-open transaction, after its now().
      const { rows } = await client.query<{ link: number; code: number; platform: number }>(
        `select
           (select count(*)::int from public.password_reset_tokens
             where user_id = $1 and used_at is null and expires_at > clock_timestamp()) as link,
           (select count(*)::int from public.password_reset_codes
             where id = $2 and consumed_at is null) as code,
           (select count(*)::int from public.platform_password_reset_codes
             where id = $3 and consumed_at is null) as platform`,
        [user, companyCode, platformCode],
      );
      expect(rows[0]).toEqual({ link: 0, code: 0, platform: 0 });
    });
  });

  test("a stale company permit does not block a live platform permit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      await reserveAndPermitAs(client, A.id, user);
      // The company caller died after its permit: both bounds lapse, the row stays.
      await client.query(
        `update public.password_reset_inflight
            set reserved_until = now() - interval '1 second',
                write_permit_until = now() - interval '1 second'
          where user_id = $1`,
        [user],
      );
      const attempt = await reservePlatformAs(client, user);
      await asServiceRole(client, `select public.issue_platform_password_write_permit($1, $2)`, [
        user,
        attempt,
      ]);

      expect(await writePassword(client, user, "platform-hash")).toBeNull();
    });
  });

  test("an update that waited on the row lock past its permit is refused", async () => {
    // Two real connections: the guard locks the reservation row, then judges
    // expiry on clock_timestamp(). Committed rows, removed in finally.
    const pool = getPool();
    const holder = await pool.connect();
    const writer = await pool.connect();
    const user = randomUUID();
    try {
      await holder.query(
        `insert into auth.users (id, instance_id, aud, role, email, encrypted_password)
         values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated',
                 'authenticated', $2, 'old-hash')`,
        [user, `fence-wait-${user}@example.test`],
      );
      await holder.query(
        `insert into public.platform_password_reset_inflight
           (user_id, owner_id, reserved_until, write_permit_until)
         values ($1, gen_random_uuid(), clock_timestamp() + interval '1 minute',
                 clock_timestamp() + interval '3 seconds')`,
        [user],
      );
      await holder.query("begin");
      await holder.query(
        `select 1 from public.platform_password_reset_inflight where user_id = $1 for update`,
        [user],
      );

      const { rows: pidRows } = await writer.query<{ pid: number }>(
        "select pg_backend_pid() as pid",
      );
      const write = writer
        .query(`update auth.users set encrypted_password = 'late-hash' where id = $1`, [user])
        .then(
          () => null,
          (error: Error) => error.message,
        );
      // The permit is still live while the writer queues behind the row lock.
      await waitUntilBlocked(pidRows[0].pid);
      const { rows: live } = await holder.query<{ live: boolean }>(
        `select write_permit_until > clock_timestamp() as live
           from public.platform_password_reset_inflight where user_id = $1`,
        [user],
      );
      expect(live[0].live).toBe(true);
      // Only then does the permit lapse, still under the lock.
      await holder.query(
        `select pg_sleep(extract(epoch from write_permit_until - clock_timestamp()) + 0.2)
           from public.platform_password_reset_inflight where user_id = $1`,
        [user],
      );
      await holder.query("commit");

      expect(await write).toContain(NOT_PERMITTED);
      const { rows } = await holder.query<{ hash: string }>(
        `select encrypted_password as hash from auth.users where id = $1`,
        [user],
      );
      expect(rows[0].hash).toBe("old-hash");
    } finally {
      await holder.query("rollback").catch(() => {});
      await holder.query(`delete from auth.users where id = $1`, [user]);
      holder.release();
      writer.release();
    }
  });
});

describe("only the attempt that still owns the reservation reopens or clears (348-350)", () => {
  test("a code, a link and a platform code stay spent after expiry plus a newer reserve", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const codeUser = A.users.admin.id;
      const code = await insertCode(client, A.id, codeUser);
      const codeAttempt = (await consumeAs(client, A.id, code, "good-hash")).attempt_id;
      const linkUser = A.users.accountant.id;
      const token = await insertToken(client, A.id, linkUser, "token-late-reopen");
      const linkAttempt = (await consumeTokenAs(client, A.id, "token-late-reopen")).attempt_id;
      const adminUser = B.users.admin.id;
      await addPlatformAdmin(client, adminUser);
      const platformCode = await insertPlatformCode(client, adminUser);
      const platformAttempt = (await consumePlatformAs(client, platformCode, "good-hash"))
        .attempt_id;
      for (const user of [codeUser, linkUser, adminUser]) {
        await expireAllReservations(client, user);
      }
      await reserveWriteAs(client, A.id, codeUser);
      await reserveWriteAs(client, A.id, linkUser);
      await reservePlatformAs(client, adminUser);

      const reopened = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ code: boolean; link: boolean }>(
          `select public.unconsume_password_reset_code($1, $2) as code,
                  public.unconsume_password_reset_token($3, $4) as link`,
          [code, codeAttempt, token, linkAttempt],
        );
        return rows[0];
      });
      const platform = await asServiceRole<{ reopened: boolean }>(
        client,
        `select public.unconsume_platform_password_reset_code($1, $2) as reopened`,
        [platformCode, platformAttempt],
      );

      expect(reopened).toEqual({ code: false, link: false });
      expect(platform.reopened).toBe(false);
      const { rows } = await client.query<{ spent: boolean }>(
        `select (select consumed_at is not null from public.password_reset_codes where id = $1)
            and (select used_at is not null from public.password_reset_tokens where id = $2)
            and (select consumed_at is not null
                   from public.platform_password_reset_codes where id = $3) as spent`,
        [code, token, platformCode],
      );
      expect(rows[0].spent).toBe(true);
    });
  });

  test("an older recovery keeps the forced change a newer super admin reset set", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const code = await insertCode(client, A.id, user);
      const recovery = (await consumeAs(client, A.id, code, "good-hash")).attempt_id;
      await expireAllReservations(client, user);
      const reset = await asServiceRole<{ attempt: string | null }>(
        client,
        `select public.reserve_password_write($1, $2) as attempt`,
        [user, A.id],
      );
      expect(reset.attempt).not.toBeNull();
      await client.query(`update public.profiles set must_change_password = true where id = $1`, [
        user,
      ]);

      const own = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ own: boolean }>(
          `select public.finalize_password_reset($1, $2, null, true) as own`,
          [user, recovery],
        );
        return rows[0].own;
      });

      expect(own).toBe(false);
      const { rows } = await client.query<{ flag: boolean }>(
        `select must_change_password as flag from public.profiles where id = $1`,
        [user],
      );
      expect(rows[0].flag).toBe(true);
    });
  });

  test("the attempt that still owns the reservation clears the forced change", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await client.query(`update public.profiles set must_change_password = true where id = $1`, [
        user,
      ]);
      const attempt = await reserveWriteAs(client, A.id, user);

      await runAsCompanyService(client, A.id, () =>
        client.query(`select public.finalize_password_reset($1, $2, null, true)`, [user, attempt]),
      );

      const { rows } = await client.query<{ flag: boolean }>(
        `select must_change_password as flag from public.profiles where id = $1`,
        [user],
      );
      expect(rows[0].flag).toBe(false);
    });
  });
});

describe("a lockout survives a failed lockout audit (348/349)", () => {
  test("the fifth wrong company code still locks the code when the audit insert fails", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      await failInserts(client, "audit_logs");

      const statuses: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await consumeAs(client, A.id, code, "wrong")).status);
      }

      expect(statuses.at(-1)).toBe("locked");
      const { rows } = await client.query<{ locked: boolean }>(
        `select locked_at is not null as locked from public.password_reset_codes where id = $1`,
        [code],
      );
      expect(rows[0].locked).toBe(true);
    });
  });

  test("the fifth wrong platform code still locks the code when the audit insert fails", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const code = await insertPlatformCode(client, A.users.admin.id);
      await failInserts(client, "platform_audit_log");

      const statuses: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await consumePlatformAs(client, code, "wrong")).status);
      }

      expect(statuses.at(-1)).toBe("locked");
      const { rows } = await client.query<{ locked: boolean }>(
        `select locked_at is not null as locked
           from public.platform_password_reset_codes where id = $1`,
        [code],
      );
      expect(rows[0].locked).toBe(true);
    });
  });
});
