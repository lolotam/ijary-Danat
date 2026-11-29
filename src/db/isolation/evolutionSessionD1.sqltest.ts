import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { captureRaiseError, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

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

/**
 * يمنح دور المحاسب في الشركة صلاحية `settings.integrations` وحدها دون `users.update`.
 */
async function grantOnlyIntegrationsToAccountant(
  client: PoolClient,
  companyId: string,
): Promise<void> {
  await client.query(
    `delete from public.role_permissions
      where company_id = $1 and role = 'accountant'
        and permission_code in ('settings.integrations', 'users.update')`,
    [companyId],
  );
  await client.query(
    `insert into public.role_permissions (company_id, role, permission_code)
     values ($1, 'accountant', 'settings.integrations')
     on conflict (company_id, role, permission_code) do nothing`,
    [companyId],
  );
}

describe("provider_configs evolution_api D1 gate (migration 345)", () => {
  test("authenticated staff with only settings.integrations cannot update evolution_api (42501)", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await grantOnlyIntegrationsToAccountant(client, A.id);
      const id = await seedProvider(client, A.id, "evolution_api");

      const err = await runAsUser(client, A.users.accountant, () =>
        captureRaiseError(client, () =>
          client.query(`update public.provider_configs set is_enabled = true where id = $1`, [id]),
        ),
      );

      expect(err).toMatchObject({ code: "42501" });
      expect((err as Error).message).toContain("EVOLUTION_SESSION_D1");
    });
  });

  test("authenticated staff with both settings.integrations and users.update can update evolution_api", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await seedProvider(client, A.id, "evolution_api");

      const result = await runAsUser(client, A.users.admin, () =>
        client.query(`update public.provider_configs set is_enabled = true where id = $1`, [id]),
      );

      expect(result.rowCount).toBe(1);
    });
  });

  test("company_service writes to evolution_api are unaffected", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await seedProvider(client, A.id, "evolution_api");

      const result = await runAsCompanyService(client, A.id, () =>
        client.query(`update public.provider_configs set is_enabled = true where id = $1`, [id]),
      );

      expect(result.rowCount).toBe(1);
    });
  });

  test("authenticated staff with only settings.integrations can still update a non-evolution, non-email row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await grantOnlyIntegrationsToAccountant(client, A.id);
      const id = await seedProvider(client, A.id, "twilio");

      const result = await runAsUser(client, A.users.accountant, () =>
        client.query(`update public.provider_configs set is_enabled = true where id = $1`, [id]),
      );

      expect(result.rowCount).toBe(1);
    });
  });
});
