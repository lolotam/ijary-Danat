import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { captureRaise, closePool, withRollback } from "@/db/testDb";
import { PROVIDER_CONFIGS_COMPANY_FK } from "@/fns/emailSenderEmbed.testkit";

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

describe("the email sender's one-snapshot read (PR #6)", () => {
  test("the foreign key the embed names links provider_configs.company_id to companies.id", async () => {
    // readSenderSettings embeds provider_configs through this key by name; a
    // rename would break that read in production only. Other keys may exist:
    // the hint picks this one.
    await withRollback(async (client) => {
      // Scoped to provider_configs: constraint names are unique per table only.
      const { rows } = await client.query<{ child_cols: string[]; parent_cols: string[] }>(
        `select array(select attname::text from pg_attribute
                       where attrelid = conrelid and attnum = any(conkey)) as child_cols,
                array(select attname::text from pg_attribute
                       where attrelid = confrelid and attnum = any(confkey)) as parent_cols
           from pg_constraint
          where contype = 'f'
            and conname = $1
            and conrelid = 'public.provider_configs'::regclass
            and confrelid = 'public.companies'::regclass`,
        [PROVIDER_CONFIGS_COMPANY_FK],
      );
      expect(rows).toEqual([{ child_cols: ["company_id"], parent_cols: ["id"] }]);
    });
  });
});
