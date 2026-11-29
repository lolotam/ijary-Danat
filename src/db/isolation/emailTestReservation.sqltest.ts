import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/*
 * حجز حصة بريد الاختبار (الترحيل 344): العدّ في جدول لا يكتبه إلا الخادم، ويحمل المشرف الذي بدأ الإرسال.
 */

/**
 * يحجز محاولة بريد اختبار للشركة باسم المشرف المحدّد بحد ساعي معيّن.
 */
function reserveCompany(client: PoolClient, actorId: string, limit: number) {
  return client.query(
    `select public.reserve_company_email_test($1, 'ops@bayt.test', 'platform', $2)`,
    [actorId, limit],
  );
}

describe("company test-email reservation (migration 344)", () => {
  test("reserves at most p_limit per hour, stores the initiating admin, and a refusal writes nothing", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;

      const refusal = await runAsCompanyService(client, A.id, async () => {
        await reserveCompany(client, actor, 2);
        await reserveCompany(client, actor, 2);
        return captureRaise(client, () => reserveCompany(client, actor, 2));
      });
      expect(refusal).toContain("EMAIL_TEST_RATE_LIMITED");

      const reservations = await client.query<{ company_id: string; actor_id: string }>(
        `select company_id, actor_id from public.email_test_reservations where company_id = any($1)`,
        [[A.id, B.id]],
      );
      expect(reservations.rows).toEqual([
        { company_id: A.id, actor_id: actor },
        { company_id: A.id, actor_id: actor },
      ]);
      const attempts = await client.query<{ initiated_by: string }>(
        `select after->>'initiated_by' as initiated_by from public.audit_logs
          where action = 'email_settings.test.attempt' and company_id = $1`,
        [A.id],
      );
      expect(attempts.rows).toEqual([{ initiated_by: actor }, { initiated_by: actor }]);
    });
  });

  test("deleting the admin who spent attempts keeps them counted against the company", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const spender = A.users.admin.id;

      await runAsCompanyService(client, A.id, async () => {
        await reserveCompany(client, spender, 2);
        await reserveCompany(client, spender, 2);
      });
      await client.query(`delete from auth.users where id = $1`, [spender]);

      const reservations = await client.query<{ actor_id: string | null }>(
        `select actor_id from public.email_test_reservations where company_id = $1`,
        [A.id],
      );
      expect(reservations.rows).toEqual([{ actor_id: null }, { actor_id: null }]);
      const refusal = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () => reserveCompany(client, A.users.accountant.id, 2)),
      );
      expect(refusal).toContain("EMAIL_TEST_RATE_LIMITED");
    });
  });

  test("refuses an actor who is not a profile of the current company", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const message = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () => reserveCompany(client, B.users.admin.id, 5)),
      );
      expect(message).toContain("EMAIL_TEST_ACTOR_REQUIRED");
    });
  });

  test("a signed-in staff user cannot inflate the company's count", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const admin = A.users.admin;

      const reservationInsert = await runAsUser(client, admin, async () => {
        // Both audit paths a browser can reach, with the attempt action name.
        await captureRaise(client, () =>
          client.query(
            `select public.write_audit('email_settings.test.attempt', 'company', $1::uuid)`,
            [A.id],
          ),
        );
        await captureRaise(client, () =>
          client.query(
            `insert into public.audit_logs (company_id, actor_id, action, role)
             values ($1, $2, 'email_settings.test.attempt', 'company_service')`,
            [A.id, admin.id],
          ),
        );
        return captureRaise(client, () =>
          client.query(
            `insert into public.email_test_reservations (company_id, actor_id, recipient, option)
             values ($1, $2, 'x@bayt.test', 'platform')`,
            [A.id, admin.id],
          ),
        );
      });
      expect(reservationInsert).toMatch(/permission denied/);

      const refusal = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () => reserveCompany(client, admin.id, 1)),
      );
      expect(refusal).toBeNull();
    });
  });
});

describe("platform test-email reservation (migration 344)", () => {
  test("a platform admin reserves at most p_limit attempts per hour", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;
      const reserve = () =>
        client.query(`select public.reserve_platform_email_test($1, 'ops@ijary.app', 1)`, [actor]);

      await reserve();
      expect(await captureRaise(client, reserve)).toContain("EMAIL_TEST_RATE_LIMITED");
      const { rows } = await client.query<{ n: number }>(
        `select count(*)::int as n from public.platform_audit_log
          where action = 'platform.email.test.attempt' and actor_id = $1`,
        [actor],
      );
      expect(rows[0].n).toBe(1);
    });
  });

  test("rows written with a company (support-session audit) do not count", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;
      await client.query(
        `insert into public.platform_audit_log (actor_id, company_id, action, entity)
         values ($1, $2, 'platform.email.test.attempt', 'company')`,
        [actor, A.id],
      );
      const refusal = await captureRaise(client, () =>
        client.query(`select public.reserve_platform_email_test($1, 'ops@ijary.app', 1)`, [actor]),
      );
      expect(refusal).toBeNull();
    });
  });

  test("browser roles cannot execute the reservations; a company cannot use the platform one", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ fn: string; role: string }>(
        `select f as fn, r as role
           from unnest(array[
             'public.reserve_company_email_test(uuid, text, text, int)',
             'public.reserve_platform_email_test(uuid, text, int)'
           ]) f,
           unnest(array['anon', 'authenticated', 'company_service']) r
          where has_function_privilege(r, f, 'execute')`,
      );
      expect(rows).toEqual([
        { fn: "public.reserve_company_email_test(uuid, text, text, int)", role: "company_service" },
      ]);
    });
  });
});
