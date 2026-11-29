import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يعلّم مدير الشركة الموجود في `seedTwoCompanies` كمالكٍ أساسي لها داخل الاختبار.
 */
async function markAsOwner(client: PoolClient, companyId: string, userId: string): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `update public.profiles set is_company_owner = true where id = $1 and company_id = $2`,
    [userId, companyId],
  );
}

describe("356_company_primary_owner: platform_delete_company_user", () => {
  test("deletes a non-owner user and writes one user.delete audit row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);

      await actAsSuperuser(client);
      const { rows: beforeProfile } = await client.query<{
        username: string | null;
        display_name: string | null;
      }>(`select username, display_name from public.profiles where id = $1`, [
        A.users.accountant.id,
      ]);

      await actAs(client, "service_role");
      await client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
        A.id,
        A.users.accountant.id,
        platformAdminId,
      ]);

      await actAsSuperuser(client);
      const { rows: profileRows } = await client.query(
        `select 1 from public.profiles where id = $1`,
        [A.users.accountant.id],
      );
      expect(profileRows).toHaveLength(0);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.accountant.id,
      ]);
      expect(authRows).toHaveLength(0);

      const { rows: audits } = await client.query<{
        actor_id: string | null;
        company_id: string | null;
        action: string;
        entity: string;
        entity_id: string | null;
        before: {
          username: string | null;
          display_name: string | null;
          was_company_owner: boolean;
        } | null;
        after: unknown;
      }>(
        `select actor_id, company_id, action, entity, entity_id, before, after
           from public.platform_audit_log
          where company_id = $1
            and action = 'user.delete'`,
        [A.id],
      );
      expect(audits).toEqual([
        {
          actor_id: platformAdminId,
          company_id: A.id,
          action: "user.delete",
          entity: "user",
          entity_id: A.users.accountant.id,
          before: {
            username: beforeProfile[0].username,
            display_name: beforeProfile[0].display_name,
            was_company_owner: false,
          },
          after: null,
        },
      ]);
    });
  });

  test("deletes the primary owner atomically without clearing the flag first, leaving no owner row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await actAsSuperuser(client);
      const { rows: beforeProfile } = await client.query<{
        username: string | null;
        display_name: string | null;
      }>(`select username, display_name from public.profiles where id = $1`, [A.users.admin.id]);

      await actAs(client, "service_role");
      await client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
        A.id,
        A.users.admin.id,
        platformAdminId,
      ]);

      await actAsSuperuser(client);
      const { rows: owners } = await client.query(
        `select 1 from public.profiles where company_id = $1 and is_company_owner`,
        [A.id],
      );
      expect(owners).toHaveLength(0);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(authRows).toHaveLength(0);

      const { rows: audits } = await client.query<{
        entity_id: string | null;
        before: {
          username: string | null;
          display_name: string | null;
          was_company_owner: boolean;
        } | null;
      }>(
        `select entity_id, before
           from public.platform_audit_log
          where company_id = $1
            and action = 'user.delete'`,
        [A.id],
      );
      expect(audits).toEqual([
        {
          entity_id: A.users.admin.id,
          before: {
            username: beforeProfile[0].username,
            display_name: beforeProfile[0].display_name,
            was_company_owner: true,
          },
        },
      ]);
    });
  });

  test("refuses deleting a platform admin or a user of another company, and is service_role-only", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);

      await runAsCompanyService(client, A.id, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
              A.id,
              A.users.accountant.id,
              platformAdminId,
            ]),
          ),
        ).toMatch(/permission denied/i);
      });

      await runAsUser(client, A.users.admin, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
              A.id,
              A.users.accountant.id,
              platformAdminId,
            ]),
          ),
        ).toMatch(/permission denied/i);
      });

      await actAsSuperuser(client);
      await client.query(
        `insert into public.platform_admins (user_id, full_name, is_active) values ($1, $2, true) on conflict do nothing`,
        [A.users.accountant.id, `Platform Admin ${A.users.accountant.id.slice(0, 8)}`],
      );

      await actAs(client, "service_role");
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
            A.id,
            A.users.accountant.id,
            platformAdminId,
          ]),
        ),
      ).toBe("PLATFORM_ADMIN_PROTECTED");

      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
            A.id,
            B.users.admin.id,
            platformAdminId,
          ]),
        ),
      ).toBe("USER_NOT_FOUND");
    });
  });

  test("rolls back completely on failure (bad actor id) so the owner keeps its flag and nothing is deleted", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await actAs(client, "service_role");
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
            A.id,
            A.users.admin.id,
            randomUUID(),
          ]),
        ),
      ).toBe("PLATFORM_ACTOR_REQUIRED");

      await actAsSuperuser(client);
      const { rows: profileRows } = await client.query<{ is_company_owner: boolean }>(
        `select is_company_owner from public.profiles where id = $1 and company_id = $2`,
        [A.users.admin.id, A.id],
      );
      expect(profileRows).toEqual([{ is_company_owner: true }]);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(authRows).toHaveLength(1);

      const { rows: audits } = await client.query(
        `select 1 from public.platform_audit_log where company_id = $1 and action = 'user.delete'`,
        [A.id],
      );
      expect(audits).toHaveLength(0);
    });
  });
});
