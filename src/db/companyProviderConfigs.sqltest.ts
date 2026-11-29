import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

const PROVIDERS = ["evolution_api", "postora", "resend", "smtp", "twilio", "whatsapp_cloud_api"];

/** ينشئ شركة تجريبية داخل الصفقة ويعيد معرّفها. */
async function insertCompany(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.companies (name_ar, name_en) values ($1, $2) returning id`,
    ["شركة المزوّدين", "Provider rows company"],
  );
  return rows[0].id;
}

/** يقرأ صفوف المزوّدين للشركة مرتّبة باسم المزوّد. */
async function providerRows(client: PoolClient, companyId: string) {
  const { rows } = await client.query<{
    provider: string;
    is_enabled: boolean;
    is_primary: boolean;
    config: Record<string, unknown>;
  }>(
    `select provider::text, is_enabled, is_primary, config
       from public.provider_configs
      where company_id = $1
      order by provider::text`,
    [companyId],
  );
  return rows;
}

// 2026-11-29, company danat-future: a company created on the platform had no
// provider rows, so its WhatsApp history sync failed with "The evolution_api
// provider row is missing" and the inbox stayed empty after a QR scan.
describe("migration 352 - provider rows per company", () => {
  test("a new company gets all six providers, disabled, with resend as primary email", async () => {
    await withRollback(async (client) => {
      const companyId = await insertCompany(client);
      await client.query(`select public.seed_company_defaults($1)`, [companyId]);

      const rows = await providerRows(client, companyId);
      expect(rows.map((row) => row.provider)).toEqual(PROVIDERS);
      expect(rows.every((row) => !row.is_enabled)).toBe(true);
      expect(rows.filter((row) => row.is_primary).map((row) => row.provider)).toEqual(["resend"]);
      expect(rows.find((row) => row.provider === "evolution_api")?.config).toEqual({
        api_base: "http://evolution:8080",
        api_key_env: "EVOLUTION_API_KEY",
      });
    });
  });

  test("seeding again keeps the company's own edits", async () => {
    await withRollback(async (client) => {
      const companyId = await insertCompany(client);
      await client.query(`select public.seed_company_provider_configs($1)`, [companyId]);
      await client.query(
        `update public.provider_configs
            set is_enabled = true, config = '{"api_base":"http://custom:8080"}'::jsonb
          where company_id = $1 and provider = 'evolution_api'`,
        [companyId],
      );

      await client.query(`select public.seed_company_provider_configs($1)`, [companyId]);

      const rows = await providerRows(client, companyId);
      expect(rows).toHaveLength(PROVIDERS.length);
      const evolution = rows.find((row) => row.provider === "evolution_api");
      expect(evolution?.is_enabled).toBe(true);
      expect(evolution?.config).toEqual({ api_base: "http://custom:8080" });
    });
  });

  test("a company that already has a primary email row keeps it as the only primary", async () => {
    await withRollback(async (client) => {
      const companyId = await insertCompany(client);
      await client.query(
        `insert into public.provider_configs (company_id, provider, is_enabled, is_primary, config)
         values ($1, 'smtp', true, true, '{}'::jsonb)`,
        [companyId],
      );

      await client.query(`select public.seed_company_provider_configs($1)`, [companyId]);

      const rows = await providerRows(client, companyId);
      expect(rows.filter((row) => row.is_primary).map((row) => row.provider)).toEqual(["smtp"]);
      expect(rows).toHaveLength(PROVIDERS.length);
    });
  });

  test("every company that existed when the migration ran has an evolution_api row", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ missing: number }>(
        `select count(*)::int as missing
           from public.companies c
          where not exists (
            select 1 from public.provider_configs pc
             where pc.company_id = c.id and pc.provider = 'evolution_api'
          )`,
      );
      expect(rows[0].missing).toBe(0);
    });
  });

  test("a null company id is refused", async () => {
    await withRollback(async (client) => {
      await expect(
        client.query(`select public.seed_company_provider_configs(null)`),
      ).rejects.toThrow(/COMPANY_REQUIRED/);
    });
  });
});
