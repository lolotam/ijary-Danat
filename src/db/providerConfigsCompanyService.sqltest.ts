import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import {
  actAsCompanyService,
  actAsCompanyUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaiseError, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يحذف صف مزوّد محدد للشركة بصفة Superuser لضمان نظافة حالة الإدراج قبل الاختبار.
 */
async function deleteProviderIfExists(
  client: PoolClient,
  companyId: string,
  provider: string,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `delete from public.provider_configs
      where company_id = $1 and provider = $2::public.notification_providers`,
    [companyId, provider],
  );
}

/**
 * يمنح دور المحاسب في الشركة صلاحية `settings.integrations` وحدها دون `users.update`.
 */
async function grantOnlyIntegrationsToAccountant(
  client: PoolClient,
  companyId: string,
): Promise<void> {
  await actAsSuperuser(client);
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

describe("provider_configs evolution guard for company_service (migration 355)", () => {
  test("company_service can insert and update a non-evolution provider_configs row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await deleteProviderIfExists(client, A.id, "resend");

      await actAsCompanyService(client, A.id);
      const inserted = await client.query<{ id: string }>(
        `insert into public.provider_configs (company_id, provider, is_enabled)
         values ($1, 'resend', false)
         returning id`,
        [A.id],
      );
      expect(inserted.rowCount).toBe(1);

      const updated = await client.query(
        `update public.provider_configs
            set is_enabled = true
          where id = $1`,
        [inserted.rows[0].id],
      );
      expect(updated.rowCount).toBe(1);
    });
  });

  test("company_service can insert and update an evolution_api provider_configs row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await deleteProviderIfExists(client, A.id, "evolution_api");

      await actAsCompanyService(client, A.id);
      const inserted = await client.query<{ id: string }>(
        `insert into public.provider_configs (company_id, provider, is_enabled)
         values ($1, 'evolution_api', false)
         returning id`,
        [A.id],
      );
      expect(inserted.rowCount).toBe(1);

      const updated = await client.query(
        `update public.provider_configs
            set is_enabled = true
          where id = $1`,
        [inserted.rows[0].id],
      );
      expect(updated.rowCount).toBe(1);
    });
  });

  test("authenticated staff without both settings.integrations and users.update is refused (42501)", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await grantOnlyIntegrationsToAccountant(client, A.id);
      await deleteProviderIfExists(client, A.id, "evolution_api");

      const { rows } = await client.query<{ id: string }>(
        `insert into public.provider_configs (company_id, provider, is_enabled)
         values ($1, 'evolution_api', false)
         returning id`,
        [A.id],
      );

      await actAsCompanyUser(client, A.users.accountant);
      const err = await captureRaiseError(client, () =>
        client.query(`update public.provider_configs set is_enabled = true where id = $1`, [
          rows[0].id,
        ]),
      );

      expect(err).toMatchObject({ code: "42501" });
      expect((err as Error).message).toContain("EVOLUTION_SESSION_D1");
    });
  });

  test("authenticated staff with both settings.integrations and users.update can update evolution_api", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await deleteProviderIfExists(client, A.id, "evolution_api");

      const { rows } = await client.query<{ id: string }>(
        `insert into public.provider_configs (company_id, provider, is_enabled)
         values ($1, 'evolution_api', false)
         returning id`,
        [A.id],
      );

      await actAsCompanyUser(client, A.users.admin);
      const result = await client.query(
        `update public.provider_configs set is_enabled = true where id = $1`,
        [rows[0].id],
      );

      expect(result.rowCount).toBe(1);
    });
  });
});
