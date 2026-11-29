import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { PASSWORD_UPDATE_TIMEOUT_MS } from "@/auth/passwordUpdateOutcome.server";
import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  addPlatformAdmin,
  consumeAs,
  consumeTokenAs,
  insertCode,
  insertToken,
  permitAs,
  recordAmbiguousAs,
  releaseAs,
  reserveAndPermitAs,
  reserveWriteAs,
} from "@/db/passwordResetSql.testkit";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

const NOT_PERMITTED = "PASSWORD_WRITE_NOT_PERMITTED";

/**
 * يغيّر كلمة مرور المستخدم في `auth.users` كما يفعل GoTrue، ويعيد رسالة الخطأ أو null.
 *
 * Runs inside a savepoint, so a refused write leaves the test transaction usable.
 */
async function writePassword(
  client: PoolClient,
  userId: string,
  hash: string,
): Promise<string | null> {
  return captureRaise(client, () =>
    client.query(`update auth.users set encrypted_password = $2 where id = $1`, [userId, hash]),
  );
}

/**
 * يقرأ تجزئة كلمة المرور المخزّنة للمستخدم.
 */
async function storedPassword(client: PoolClient, userId: string): Promise<string | null> {
  const { rows } = await client.query<{ encrypted_password: string | null }>(
    `select encrypted_password from auth.users where id = $1`,
    [userId],
  );
  return rows[0].encrypted_password;
}

/**
 * يقرأ معرّف المحاولة التي تملك حجز المستخدم في الشركة الآن، أو null.
 */
async function reservationOwner(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ owner_id: string }>(
    `select owner_id from public.password_reset_inflight
      where company_id = $1 and user_id = $2 and reserved_until > now()`,
    [companyId, userId],
  );
  return rows[0]?.owner_id ?? null;
}

/**
 * يُنهي حجز المستخدم وتصريحه زمنياً، كأن الخادم مات قبل أن يحرّره.
 */
async function expireReservation(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<void> {
  await client.query(
    `update public.password_reset_inflight
        set reserved_until = now() - interval '1 second',
            write_permit_until = now() - interval '1 second'
      where company_id = $1 and user_id = $2`,
    [companyId, userId],
  );
}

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

describe("the GoTrue write fence on auth.users (migration 351, D7)", () => {
  test("refuses a password change with no permit and keeps the old hash", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const before = await storedPassword(client, A.users.admin.id);

      expect(await writePassword(client, A.users.admin.id, "late-hash")).toContain(NOT_PERMITTED);
      expect(await storedPassword(client, A.users.admin.id)).toBe(before);
    });
  });

  test("refuses a write on a reservation whose permit was never issued", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      expect(await reserveWriteAs(client, A.id, A.users.admin.id)).not.toBeNull();

      expect(await writePassword(client, A.users.admin.id, "early-hash")).toContain(NOT_PERMITTED);
    });
  });

  test("lets one write through on a live permit, then refuses the same permit twice", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await reserveAndPermitAs(client, A.id, A.users.admin.id);

      expect(await writePassword(client, A.users.admin.id, "first-hash")).toBeNull();
      expect(await writePassword(client, A.users.admin.id, "second-hash")).toContain(NOT_PERMITTED);
      expect(await storedPassword(client, A.users.admin.id)).toBe("first-hash");
    });
  });

  test("refuses a write whose permit expired, though the reservation still runs", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await reserveAndPermitAs(client, A.id, A.users.admin.id);
      await client.query(
        `update public.password_reset_inflight
            set write_permit_until = now() - interval '1 second'
          where company_id = $1`,
        [A.id],
      );

      expect(await writePassword(client, A.users.admin.id, "late-hash")).toContain(NOT_PERMITTED);
      expect(await reservationOwner(client, A.id, A.users.admin.id)).not.toBeNull();
    });
  });

  test("refuses the late write of an attempt that was released or turned ambiguous", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const released = await reserveAndPermitAs(client, A.id, A.users.admin.id);
      await releaseAs(client, A.id, A.users.admin.id, released);
      expect(await writePassword(client, A.users.admin.id, "after-release")).toContain(
        NOT_PERMITTED,
      );

      const ambiguous = await reserveAndPermitAs(client, A.id, A.users.accountant.id);
      await recordAmbiguousAs(client, A.id, A.users.accountant.id, ambiguous);
      expect(await writePassword(client, A.users.accountant.id, "after-hold")).toContain(
        NOT_PERMITTED,
      );
    });
  });

  test("leaves updates that keep the password, and new users, alone", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const updated = await captureRaise(client, () =>
        client.query(`update auth.users set raw_user_meta_data = '{"x":1}' where id = $1`, [
          A.users.admin.id,
        ]),
      );
      const inserted = await captureRaise(client, () =>
        client.query(
          `insert into auth.users (id, instance_id, aud, role, email, encrypted_password)
           values (gen_random_uuid(), '00000000-0000-0000-0000-000000000000',
                   'authenticated', 'authenticated', 'fence-new@example.test', 'new-hash')`,
        ),
      );

      expect(updated).toBeNull();
      expect(inserted).toBeNull();
    });
  });

  test("accepts a write on the super admin's platform permit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const reserved = await asServiceRole<{ attempt: string | null }>(
        client,
        `select public.reserve_platform_password_write($1) as attempt`,
        [A.users.admin.id],
      );

      expect(reserved.attempt).not.toBeNull();
      expect(await writePassword(client, A.users.admin.id, "before-permit")).toContain(
        NOT_PERMITTED,
      );
      const permitted = await asServiceRole<{ ok: boolean }>(
        client,
        `select public.issue_platform_password_write_permit($1, $2) as ok`,
        [A.users.admin.id, reserved.attempt],
      );
      expect(permitted.ok).toBe(true);
      expect(await writePassword(client, A.users.admin.id, "platform-hash")).toBeNull();
    });
  });

  test("orders the bounds: GoTrue timeout < write permit < reservation", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ permit: string; reservation: string }>(
        `select extract(epoch from public.password_write_permit_ttl()) * 1000 as permit,
                extract(epoch from public.password_reset_inflight_ttl()) * 1000 as reservation`,
      );

      expect(Number(rows[0].permit)).toBeGreaterThan(PASSWORD_UPDATE_TIMEOUT_MS);
      expect(Number(rows[0].reservation)).toBeGreaterThan(Number(rows[0].permit));
    });
  });

  test("the guard runs as a definer that bypasses the reservation tables' forced RLS", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ definer: boolean; bypass: boolean }>(
        `select p.prosecdef as definer, (r.rolbypassrls or r.rolsuper) as bypass
           from pg_proc p join pg_roles r on r.oid = p.proowner
          where p.proname = 'guard_password_write'
            and p.pronamespace = 'public'::regnamespace`,
      );

      expect(rows).toEqual([{ definer: true, bypass: true }]);
    });
  });
});

describe("every writer reserves, and attempts never cross (migrations 348-350)", () => {
  test("a recovery in flight refuses a signed-in change, and the reverse", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      expect((await consumeAs(client, A.id, code, "good-hash")).status).toBe("ok");
      expect(await reserveWriteAs(client, A.id, A.users.admin.id)).toBeNull();

      const second = await insertCode(client, A.id, A.users.accountant.id);
      expect(await reserveWriteAs(client, A.id, A.users.accountant.id)).not.toBeNull();
      expect((await consumeAs(client, A.id, second, "good-hash")).status).toBe("held");
    });
  });

  test("an older attempt's ambiguous record deletes nothing of a newer attempt", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const first = await consumeAs(
        client,
        A.id,
        await insertCode(client, A.id, user),
        "good-hash",
      );
      await expireReservation(client, A.id, user);
      const second = await consumeAs(
        client,
        A.id,
        await insertCode(client, A.id, user),
        "good-hash",
      );

      expect(await recordAmbiguousAs(client, A.id, user, first.attempt_id)).toBe(false);
      expect(await reservationOwner(client, A.id, user)).toBe(second.attempt_id);
      const { rows } = await client.query(
        `select 1 from public.password_reset_events
          where company_id = $1 and kind = 'ambiguous' and account_key = $2`,
        [A.id, user],
      );
      expect(rows).toHaveLength(0);
    });
  });

  test.each([
    { label: "unspent", spend: false, reopened: true },
    { label: "spent by another write", spend: true, reopened: false },
  ])("a rejected attempt reopens its code only while its permit is $label", async (row) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const code = await insertCode(client, A.id, user);
      const attempt = await consumeAs(client, A.id, code, "good-hash");
      expect(await permitAs(client, A.id, user, attempt.attempt_id)).toBe(true);
      // An older attempt's late GoTrue write lands on this attempt's permit.
      if (row.spend) expect(await writePassword(client, user, "late-hash")).toBeNull();

      const { rows } = await runAsCompanyService(client, A.id, () =>
        client.query<{ reopened: boolean }>(
          `select public.unconsume_password_reset_code($1, $2) as reopened`,
          [code, attempt.attempt_id],
        ),
      );

      expect(rows[0].reopened).toBe(row.reopened);
    });
  });

  test.each([
    { label: "unspent", spend: false, unspent: true },
    { label: "spent by a write", spend: true, unspent: false },
  ])("revoking a $label permit answers $unspent and leaves no live permit", async (row) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveAndPermitAs(client, A.id, user);
      if (row.spend) expect(await writePassword(client, user, "late-hash")).toBeNull();

      const { rows } = await runAsCompanyService(client, A.id, () =>
        client.query<{ unspent: boolean }>(
          `select public.revoke_password_write_permit($1, $2) as unspent`,
          [user, attempt],
        ),
      );

      expect(rows[0].unspent).toBe(row.unspent);
      expect(await writePassword(client, user, "after-revoke")).toContain(NOT_PERMITTED);
    });
  });

  test("revoking the super admin's unspent platform permit refuses a later write", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const admin = A.users.admin.id;
      await addPlatformAdmin(client, admin);
      const { attempt } = await asServiceRole<{ attempt: string }>(
        client,
        `select public.reserve_platform_password_write($1) as attempt`,
        [admin],
      );
      await asServiceRole(client, `select public.issue_platform_password_write_permit($1, $2)`, [
        admin,
        attempt,
      ]);

      const revoked = await asServiceRole<{ unspent: boolean }>(
        client,
        `select public.revoke_platform_password_write_permit($1, $2) as unspent`,
        [admin, attempt],
      );

      expect(revoked.unspent).toBe(true);
      expect(await writePassword(client, admin, "after-revoke")).toContain(NOT_PERMITTED);
    });
  });

  test("a reopened code gets a fresh attempt; the first attempt's late release frees nothing", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const code = await insertCode(client, A.id, user);
      const first = await consumeAs(client, A.id, code, "good-hash");
      await runAsCompanyService(client, A.id, () =>
        client.query(`select public.unconsume_password_reset_code($1, $2)`, [
          code,
          first.attempt_id,
        ]),
      );
      await expireReservation(client, A.id, user);
      const second = await consumeAs(client, A.id, code, "good-hash");

      expect(second.status).toBe("ok");
      expect(second.attempt_id).not.toBe(first.attempt_id);
      expect(await releaseAs(client, A.id, user, first.attempt_id)).toBe(false);
      expect(await reservationOwner(client, A.id, user)).toBe(second.attempt_id);
    });
  });

  test("a stale finalize closes nothing requested after a newer write", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const stale = await reserveWriteAs(client, A.id, user);
      await expireReservation(client, A.id, user);
      const newer = await reserveAndPermitAs(client, A.id, user);
      /**
       * ينهي كتابة المحاولة المعطاة بدور `company_service` ويعيد هل كان الحجز لها.
       */
      const finalize = (attempt: string | null) =>
        runAsCompanyService(client, A.id, async () => {
          const { rows } = await client.query<{ own: boolean }>(
            `select public.finalize_password_reset($1, $2) as own`,
            [user, attempt],
          );
          return rows[0].own;
        });
      expect(await finalize(newer)).toBe(true);
      // A new recovery, requested after the newer write landed.
      await insertToken(client, A.id, user, "token-after-newer-write");
      const code = await insertCode(client, A.id, user);

      expect(await finalize(stale)).toBe(false);

      const { rows } = await client.query<{ consumed_at: string | null }>(
        `select consumed_at from public.password_reset_codes where id = $1`,
        [code],
      );
      expect(rows[0].consumed_at).toBeNull();
      expect((await consumeTokenAs(client, A.id, "token-after-newer-write")).status).toBe("ok");
    });
  });
});

describe("consume edge cases (migrations 348-350)", () => {
  test("a link deleted between the lookup and the locking reread reads invalid", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await insertToken(client, A.id, A.users.admin.id, "token-vanishing");
      // Rolled back with the test: the user lock now deletes the link first,
      // exactly what a concurrent delete between the two reads would do.
      await client.query(`
        create or replace function public.lock_password_reset_user(p_user_id uuid)
        returns void language plpgsql security definer set search_path = public as $$
        begin
          delete from public.password_reset_tokens where user_id = p_user_id;
        end;
        $$`);

      expect(await consumeTokenAs(client, A.id, "token-vanishing")).toEqual({
        status: "invalid",
        user_id: null,
        token_id: null,
        attempt_id: null,
      });
    });
  });

  test("the fifth wrong company code writes one lockout audit with the client IP", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      for (let i = 0; i < 6; i += 1) {
        await consumeAs(client, A.id, code, "wrong", "10.1.2.3");
      }

      const { rows } = await client.query<{ company_id: string; ip: string | null }>(
        `select company_id, after ->> 'client_ip' as ip from public.audit_logs
          where action = 'auth.password_reset.lockout' and entity_id = $1`,
        [A.users.admin.id],
      );
      expect(rows).toEqual([{ company_id: A.id, ip: "10.1.2.3" }]);
    });
  });

  test("the fifth wrong platform code writes one platform lockout audit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const { rows: codes } = await client.query<{ id: string }>(
        `insert into public.platform_password_reset_codes
           (user_id, identifier_hash, code_hash, expires_at)
         values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
        [A.users.admin.id],
      );
      for (let i = 0; i < 6; i += 1) {
        await asServiceRole(
          client,
          `select * from public.consume_platform_password_reset_code($1, 'wrong', '10.1.2.4')`,
          [codes[0].id],
        );
      }

      const { rows } = await client.query<{ ip: string }>(
        `select ip::text as ip from public.platform_audit_log
          where action = 'platform.password_reset.lockout' and actor_id = $1`,
        [A.users.admin.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].ip).toMatch(/^10\.1\.2\.4/);
    });
  });
});
