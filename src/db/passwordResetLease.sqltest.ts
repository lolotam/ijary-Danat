import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  addPlatformAdmin,
  asServiceRole,
  consumeAs,
  consumePlatformAs,
  consumeTokenAs,
  insertCode,
  insertPlatformCode,
  insertToken,
  recordAmbiguousAs,
  reservePlatformAs,
  reserveWriteAs,
} from "@/db/passwordResetSql.testkit";
import { closePool, withRollback } from "@/db/testDb";

/**
 * الانتظار لا يُسجَّل إلا لحجز حيّ، واستهلاك ينتظر خلف 'reset' يُختم بعده فتبقى إعادة فتحه
 * ممكنة، والدوال التي تقرأ الحجوزات بعد القفل متقلّبة فتقرأ لقطة ما بعده (migrations 348-350).
 */

afterAll(closePool);

/**
 * يُنهي صلاحية حجز المستخدم في الجدول المعطى دون أن يستبدل صاحبه.
 */
async function expireLease(
  client: PoolClient,
  table: "password_reset_inflight" | "platform_password_reset_inflight",
  userId: string,
): Promise<void> {
  await client.query(
    `update public.${table}
        set reserved_until = clock_timestamp() - interval '1 second', write_permit_until = null
      where user_id = $1`,
    [userId],
  );
}

/**
 * يعدّ حجوزات المستخدم وأحداث الانتظار في الجانبين.
 */
async function leaseState(
  client: PoolClient,
  userId: string,
): Promise<{ company: number; platform: number; holds: number }> {
  const { rows } = await client.query<{ company: number; platform: number; holds: number }>(
    `select
       (select count(*)::int from public.password_reset_inflight where user_id = $1) as company,
       (select count(*)::int from public.platform_password_reset_inflight where user_id = $1)
         as platform,
       ((select count(*)::int from public.password_reset_events
          where kind = 'ambiguous' and account_key = $1::text)
        + (select count(*)::int from public.platform_password_reset_events
          where kind = 'ambiguous' and account_key = $1::text)) as holds`,
    [userId],
  );
  return rows[0];
}

/**
 * يسجّل نتيجة غامضة لمحاولة المنصة بدور `service_role`، ويعيد هل سُجّل الانتظار.
 */
async function recordPlatformAmbiguous(
  client: PoolClient,
  userId: string,
  attemptId: string | null,
): Promise<boolean> {
  const row = await asServiceRole<{ held: boolean }>(
    client,
    `select public.record_platform_password_reset_ambiguous($1, $2) as held`,
    [userId, attemptId],
  );
  return row.held;
}

describe("an ambiguous hold needs a live lease (348, 349)", () => {
  test("an expired company lease with no newer write starts no hold but still asks for the sweep", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      const attempt = await reserveWriteAs(client, A.id, user);
      await expireLease(client, "password_reset_inflight", user);

      expect(await recordAmbiguousAs(client, A.id, user, attempt)).toBe(true);
      expect(await leaseState(client, user)).toEqual({ company: 0, platform: 0, holds: 0 });
    });
  });

  test("an expired platform lease with no newer write starts no hold but still asks for the sweep", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const attempt = await reservePlatformAs(client, user);
      await expireLease(client, "platform_password_reset_inflight", user);

      expect(await recordPlatformAmbiguous(client, user, attempt)).toBe(true);
      expect(await leaseState(client, user)).toEqual({ company: 0, platform: 0, holds: 0 });
    });
  });

  test("a newer platform write makes an older company attempt's hold refuse", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const older = await reserveWriteAs(client, A.id, user);
      await expireLease(client, "password_reset_inflight", user);
      expect(await reservePlatformAs(client, user)).not.toBeNull();

      expect(await recordAmbiguousAs(client, A.id, user, older)).toBe(false);
      expect(await leaseState(client, user)).toEqual({ company: 0, platform: 1, holds: 0 });
    });
  });

  test("a newer company write makes an older platform attempt's hold refuse", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const user = A.users.admin.id;
      await addPlatformAdmin(client, user);
      const older = await reservePlatformAs(client, user);
      await expireLease(client, "platform_password_reset_inflight", user);
      expect(await reserveWriteAs(client, A.id, user)).not.toBeNull();

      expect(await recordPlatformAmbiguous(client, user, older)).toBe(false);
      expect(await leaseState(client, user)).toEqual({ company: 1, platform: 0, holds: 0 });
    });
  });
});

/** طريقة استهلاك واحدة وإعادة فتحها، لكل نوع من بيانات الاستعادة. */
interface ConsumePath {
  credential: string;
  /** يمحو بيانات المستخدم كما بعد كتابة ناجحة، فيسجّل 'reset' بعد بداية المعاملة. */
  reset: (client: PoolClient, companyId: string, userId: string) => Promise<unknown>;
  /** ينشئ بيانات جديدة ويستهلكها، ويعيد ما تحتاجه إعادة الفتح. */
  consume: (
    client: PoolClient,
    companyId: string,
    userId: string,
  ) => Promise<{ id: string; attempt: string | null }>;
  /** يعيد فتح البيانات للمحاولة، ويعيد هل أُعيد الفتح. */
  reopen: (
    client: PoolClient,
    companyId: string,
    id: string,
    attempt: string | null,
  ) => Promise<boolean>;
}

/**
 * يسجّل 'reset' للمستخدم في الشركة بدور `company_service`، كما يفعل الإبطال بعد كتابة.
 */
async function resetCompany(client: PoolClient, companyId: string, userId: string) {
  await runAsCompanyService(client, companyId, () =>
    client.query(`select public.revoke_password_reset_credentials($1)`, [userId]),
  );
}

/**
 * يعيد فتح ما استُهلك بدالة التعويض المسمّاة بدور `company_service`.
 */
async function reopenCompany(
  client: PoolClient,
  companyId: string,
  fn: "unconsume_password_reset_code" | "unconsume_password_reset_token",
  id: string,
  attempt: string | null,
): Promise<boolean> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ ok: boolean }>(`select public.${fn}($1, $2) as ok`, [
      id,
      attempt,
    ]);
    return rows[0].ok;
  });
}

const CONSUME_PATHS: ConsumePath[] = [
  {
    credential: "company code",
    reset: resetCompany,
    consume: async (client, companyId, userId) => {
      const id = await insertCode(client, companyId, userId);
      const consumed = await consumeAs(client, companyId, id, "good-hash");
      return { id, attempt: consumed.attempt_id };
    },
    reopen: (client, companyId, id, attempt) =>
      reopenCompany(client, companyId, "unconsume_password_reset_code", id, attempt),
  },
  {
    credential: "link",
    reset: resetCompany,
    consume: async (client, companyId, userId) => {
      await insertToken(client, companyId, userId, "fresh-token");
      const consumed = await consumeTokenAs(client, companyId, "fresh-token");
      return { id: consumed.token_id ?? "", attempt: consumed.attempt_id };
    },
    reopen: (client, companyId, id, attempt) =>
      reopenCompany(client, companyId, "unconsume_password_reset_token", id, attempt),
  },
  {
    credential: "platform code",
    reset: async (client, _companyId, userId) => {
      await addPlatformAdmin(client, userId);
      await asServiceRole(client, `select public.revoke_platform_password_reset_codes($1)`, [
        userId,
      ]);
    },
    consume: async (client, _companyId, userId) => {
      const id = await insertPlatformCode(client, userId);
      const consumed = await consumePlatformAs(client, id, "good-hash");
      return { id, attempt: consumed.attempt_id };
    },
    reopen: async (client, _companyId, id, attempt) => {
      const row = await asServiceRole<{ ok: boolean }>(
        client,
        `select public.unconsume_platform_password_reset_code($1, $2) as ok`,
        [id, attempt],
      );
      return row.ok;
    },
  },
];

describe("a consume is stamped after the reset it waited behind (348-350)", () => {
  // One transaction stands in for a consume that waited on the user lock:
  // its `now()` is the transaction start, before the reset's clock stamp, as
  // it would be for a consume whose transaction began before the wait.
  test.each(CONSUME_PATHS)(
    "a $credential consumed after a reset in its transaction can still be reopened",
    async ({ reset, consume, reopen }) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);
        const user = A.users.admin.id;
        await reset(client, A.id, user);

        const { id, attempt } = await consume(client, A.id, user);

        expect(attempt).not.toBeNull();
        expect(await reopen(client, A.id, id, attempt)).toBe(true);
      });
    },
  );
});

describe("lookups read after the user lock take their own snapshot (348-350)", () => {
  // The race (a permit committing between a statement's snapshot and its
  // lock) cannot be timed from a test: it sits inside one expression. What
  // prevents it is pinned instead: a volatile function takes a fresh
  // snapshot for its query, a stable one reuses its caller's.
  test("every reservation lookup a locked caller reads is volatile", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ proname: string; provolatile: string }>(
        `select proname, provolatile from pg_proc
          where pronamespace = 'public'::regnamespace
            and proname = any($1::text[])
          order by proname`,
        [
          [
            "password_reset_held",
            "password_write_in_flight",
            "platform_password_reset_held",
            "platform_password_write_busy",
          ],
        ],
      );

      expect(rows).toEqual([
        { proname: "password_reset_held", provolatile: "v" },
        { proname: "password_write_in_flight", provolatile: "v" },
        { proname: "platform_password_reset_held", provolatile: "v" },
        { proname: "platform_password_write_busy", provolatile: "v" },
      ]);
    });
  });
});
