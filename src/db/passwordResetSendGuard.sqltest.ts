import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  consumeAs,
  insertCode,
  insertToken,
  recordAmbiguousAs,
  reserveAndPermitAs,
  reserveWriteAs,
} from "@/db/passwordResetSql.testkit";
import { captureRaise, captureRaiseError, closePool, getPool, withRollback } from "@/db/testDb";

/**
 * حارسا ولادة بيانات الاستعادة أثناء كتابة قيد التنفيذ (الرابط عند الإدراج، والرمز عند
 * كتابة بصمته)، وإنهاء الكتابة الذي لا يعمل إلا لحجز حيّ تملكه المحاولة، وختم أحداث
 * الانتظار بعد القفل (migrations 348-350).
 */

afterAll(closePool);

const IN_FLIGHT = "PASSWORD_RESET_WRITE_IN_FLIGHT";
/** SQLSTATE of a foreign key violation. */
const FOREIGN_KEY_VIOLATION = "23503";

/**
 * يكتب بصمة رمز جديدة على طلب كما يفعل إرسال الخادم، بدور `company_service`.
 */
async function writeCodeHashAs(client: PoolClient, companyId: string, id: string): Promise<void> {
  await runAsCompanyService(client, companyId, () =>
    client.query(
      `update public.password_reset_codes set code_hash = 'sent-hash', sends = sends + 1
        where id = $1`,
      [id],
    ),
  );
}

/**
 * يقرأ حالة طلب الرمز: المستخدم، والبصمة، وهل استُهلك.
 */
async function codeRow(
  client: PoolClient,
  id: string,
): Promise<{ user_id: string | null; code_hash: string | null; consumed: boolean }> {
  const { rows } = await client.query<{
    user_id: string | null;
    code_hash: string | null;
    consumed: boolean;
  }>(
    `select user_id, code_hash, consumed_at is not null as consumed
       from public.password_reset_codes where id = $1`,
    [id],
  );
  return rows[0];
}

/**
 * ينهي كتابة محاولة بدور `company_service` مع إزالة وسم التغيير الإجباري، ويعيد هل كانت لها.
 */
async function finalizeAs(
  client: PoolClient,
  companyId: string,
  userId: string,
  attemptId: string,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ own: boolean }>(
      `select public.finalize_password_reset($1, $2, null, true) as own`,
      [userId, attemptId],
    );
    return rows[0].own;
  });
}

/**
 * يُنهي صلاحية حجز المستخدم في الشركة دون أن يستبدل صاحبه.
 */
async function expireLease(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `update public.password_reset_inflight
        set reserved_until = clock_timestamp() - interval '1 second',
            write_permit_until = null
      where user_id = $1`,
    [userId],
  );
}

/**
 * يعدّ أحداث 'reset' للمستخدم في الشركة.
 */
async function resetEvents(client: PoolClient, userId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from public.password_reset_events
      where kind = 'reset' and account_key = $1`,
    [userId],
  );
  return rows[0].n;
}

describe("no usable recovery credential is born while a write is in flight (350)", () => {
  test("a link is refused between the permit and the write", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await reserveAndPermitAs(client, A.id, user);

      const linkError = await captureRaise(client, () =>
        insertToken(client, A.id, user, "token-during-write"),
      );

      expect(linkError).toContain(IN_FLIGHT);
    });
  });

  test("a send during the write writes no code and leaves the request real and pending", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await reserveAndPermitAs(client, A.id, user);
      const request = await insertCode(client, A.id, user, { codeHash: null });

      const sendError = await captureRaise(client, () => writeCodeHashAs(client, A.id, request));

      expect(sendError).toContain(IN_FLIGHT);
      expect(await codeRow(client, request)).toEqual({
        user_id: user,
        code_hash: null,
        consumed: false,
      });
    });
  });

  test("a resend once the write is clear writes a code", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveAndPermitAs(client, A.id, user);
      const request = await insertCode(client, A.id, user, { codeHash: null });
      await finalizeAs(client, A.id, user, attempt);

      await writeCodeHashAs(client, A.id, request);

      expect(await codeRow(client, request)).toEqual({
        user_id: user,
        code_hash: "sent-hash",
        consumed: false,
      });
    });
  });

  test("a code send never waits on the user lock and reads contention as a write in flight", async () => {
    // Two real connections: the holder takes the user lock as a consume or
    // permit would; the writer's statement timeout fails the test if it waits.
    const holder = await getPool().connect();
    try {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);
        const user = A.users.admin.id;
        const request = await insertCode(client, A.id, user, { codeHash: null });
        await holder.query("begin");
        await holder.query(`select public.lock_password_reset_user($1)`, [user]);
        await client.query("set local statement_timeout = '2s'");

        const sendError = await captureRaise(client, () => writeCodeHashAs(client, A.id, request));

        expect(sendError).toContain(IN_FLIGHT);
      });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  test.each([
    {
      credential: "link",
      insert: (c: PoolClient, co: string, u: string) => insertToken(c, co, u, "x"),
    },
    { credential: "code", insert: (c: PoolClient, co: string, u: string) => insertCode(c, co, u) },
  ])(
    "a $credential naming another company's user fails its foreign key, never revealing that user's write",
    async ({ insert }) => {
      await withRollback(async (client) => {
        const { A, B } = await seedTwoCompanies(client);
        const foreign = B.users.admin.id;
        await reserveAndPermitAs(client, B.id, foreign);

        const error = await captureRaiseError(client, () => insert(client, A.id, foreign));

        expect((error as { code?: string }).code).toBe(FOREIGN_KEY_VIOLATION);
      });
    },
  );
});

describe("finalize acts only for the attempt that holds a live lease (350)", () => {
  test("a late finalize of an older attempt leaves a newer attempt's reopen possible", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const older = await reserveAndPermitAs(client, A.id, user);
      await expireLease(client, user);
      const code = await insertCode(client, A.id, user);
      const newer = await consumeAs(client, A.id, code, "good-hash");

      expect(await finalizeAs(client, A.id, user, older)).toBe(false);
      // The newer write was refused definitively: its consumed code reopens.
      const reopened = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ ok: boolean }>(
          `select public.unconsume_password_reset_code($1, $2) as ok`,
          [code, newer.attempt_id],
        );
        return rows[0].ok;
      });

      expect(newer.status).toBe("ok");
      expect(reopened).toBe(true);
    });
  });

  test("an expired lease the owner still names does nothing but drop its row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveAndPermitAs(client, A.id, user);
      await client.query(`update public.profiles set must_change_password = true where id = $1`, [
        user,
      ]);
      await expireLease(client, user);
      const laterCode = await insertCode(client, A.id, user);

      expect(await finalizeAs(client, A.id, user, attempt)).toBe(false);
      const { rows } = await client.query<{ flag: boolean; leases: number }>(
        `select (select must_change_password from public.profiles where id = $1) as flag,
                (select count(*)::int from public.password_reset_inflight where user_id = $1)
                  as leases`,
        [user],
      );
      expect(rows[0]).toEqual({ flag: true, leases: 0 });
      expect(await resetEvents(client, user)).toBe(0);
      expect((await codeRow(client, laterCode)).consumed).toBe(false);
    });
  });
});

describe("the ambiguity hold starts when it is recorded, not when its transaction began (348)", () => {
  test("an ambiguous event recorded after a wait is stamped after that wait", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveWriteAs(client, A.id, user);
      await client.query("select pg_sleep(0.2)");

      expect(await recordAmbiguousAs(client, A.id, user, attempt)).toBe(true);
      const { rows } = await client.query<{ late: boolean }>(
        `select created_at >= now() + interval '0.2 seconds' as late
           from public.password_reset_events where kind = 'ambiguous' and account_key = $1`,
        [user],
      );
      expect(rows[0].late).toBe(true);
    });
  });
});
