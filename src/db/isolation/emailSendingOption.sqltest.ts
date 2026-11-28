import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يقرأ طريقة إرسال البريد المخزّنة لشركة بصفة Superuser.
 *
 * Read outside any company context so the assertion sees the stored value,
 * not what a policy lets the acting role see.
 */
async function storedOption(client: PoolClient, companyId: string): Promise<string> {
  const { rows } = await client.query<{ email_sending_option: string }>(
    `select email_sending_option from public.companies where id = $1`,
    [companyId],
  );
  return rows[0].email_sending_option;
}

describe("companies.email_sending_option (migration 344)", () => {
  test("defaults to the platform sender", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      expect(await storedOption(client, A.id)).toBe("platform");
    });
  });

  test("the check refuses an option outside platform / resend / smtp", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const message = await captureRaise(client, () =>
        client.query(`update public.companies set email_sending_option = 'gmail' where id = $1`, [
          A.id,
        ]),
      );
      expect(message).toContain("companies_email_sending_option_check");
    });
  });

  test("company_service changes its own company's option and never another company's", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);

      await runAsCompanyService(client, A.id, async () => {
        const own = await client.query(
          `update public.companies set email_sending_option = 'resend' where id = $1`,
          [A.id],
        );
        expect(own.rowCount).toBe(1);
        const other = await client.query(
          `update public.companies set email_sending_option = 'smtp' where id = $1`,
          [B.id],
        );
        expect(other.rowCount).toBe(0);
      });

      expect(await storedOption(client, A.id)).toBe("resend");
      expect(await storedOption(client, B.id)).toBe("platform");
    });
  });

  test("a signed-in staff user cannot change the option directly through the API", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const message = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () =>
          client.query(`update public.companies set email_sending_option = 'smtp' where id = $1`, [
            A.id,
          ]),
        ),
      );
      expect(message).toContain("EMAIL_OPTION_SERVER_ONLY");
      expect(await storedOption(client, A.id)).toBe("platform");
    });
  });
});

/**
 * ينشئ صف مزوّد للشركة بصفة Superuser ويعيد معرّفه.
 */
async function seedProvider(
  client: PoolClient,
  companyId: string,
  provider: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.provider_configs (company_id, provider, is_enabled)
     values ($1, $2, false) returning id`,
    [companyId, provider],
  );
  return rows[0].id;
}

describe("provider_configs email rows are server-only (migration 344, D1)", () => {
  test.each([
    [
      "insert",
      "resend",
      `insert into public.provider_configs (company_id, provider) values ($1, 'resend')`,
    ],
    ["update", "smtp", `update public.provider_configs set is_enabled = true where id = $1`],
    ["delete", "resend", `delete from public.provider_configs where id = $1`],
  ] as const)("staff cannot %s a %s row directly", async (op, provider, sql) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = op === "insert" ? null : await seedProvider(client, A.id, provider);
      const message = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () => client.query(sql, [id ?? A.id])),
      );
      expect(message).toContain("EMAIL_OPTION_SERVER_ONLY");
    });
  });

  test("staff still manage a WhatsApp provider row directly", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await seedProvider(client, A.id, "evolution_api");
      const result = await runAsUser(client, A.users.admin, () =>
        client.query(`update public.provider_configs set is_enabled = true where id = $1`, [id]),
      );
      expect(result.rowCount).toBe(1);
    });
  });
});

describe("test-email quota reservation (migration 344)", () => {
  test("a company reserves at most p_limit attempts per hour; a refusal writes nothing", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const reserve = () =>
        client.query(`select public.reserve_company_email_test('ops@bayt.test', 'platform', 2)`);

      const refusal = await runAsCompanyService(client, A.id, async () => {
        await reserve();
        await reserve();
        return captureRaise(client, reserve);
      });
      expect(refusal).toContain("EMAIL_TEST_RATE_LIMITED");

      const { rows } = await client.query<{ company_id: string; n: number }>(
        `select company_id, count(*)::int as n from public.audit_logs
          where action = 'email_settings.test.attempt' and company_id = any($1)
          group by company_id`,
        [[A.id, B.id]],
      );
      expect(rows).toEqual([{ company_id: A.id, n: 2 }]);
    });
  });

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

  test("browser roles cannot execute the reservations; a company cannot use the platform one", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ fn: string; role: string }>(
        `select f as fn, r as role
           from unnest(array[
             'public.reserve_company_email_test(text, text, int)',
             'public.reserve_platform_email_test(uuid, text, int)'
           ]) f,
           unnest(array['anon', 'authenticated', 'company_service']) r
          where has_function_privilege(r, f, 'execute')`,
      );
      expect(rows).toEqual([
        { fn: "public.reserve_company_email_test(text, text, int)", role: "company_service" },
      ]);
    });
  });
});
