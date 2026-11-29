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

/**
 * ينفّذ عبارة تعديل داخل نقطة حفظ ويؤكد منعها برفع خطأ (حماية المالك أو RLS/الصلاحيات) أو بتأثّر 0 صف.
 */
async function expectBlockedMutation(
  client: PoolClient,
  run: () => Promise<{ rowCount: number | null }>,
): Promise<void> {
  let rowCount: number | null = null;
  const err = await captureRaise(client, async () => {
    const res = await run();
    rowCount = res.rowCount;
  });
  if (err !== null) {
    expect(err).toMatch(/COMPANY_OWNER_PROTECTED|row-level security|permission denied/i);
  } else {
    expect(rowCount).toBe(0);
  }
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

  test("refuses an unknown actor id (authorization check) and leaves the owner untouched", async () => {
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

  test("rolls back completely when failing after the delete started (valid actor, audit trigger raises)", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await actAsSuperuser(client);
      await client.query(`
        create or replace function public.test_fail_user_delete_audit()
        returns trigger
        language plpgsql
        as $$
        begin
          if new.action = 'user.delete' then
            raise exception 'SIMULATED_AUDIT_FAILURE';
          end if;
          return new;
        end;
        $$;
        create trigger zz_test_fail_user_delete_audit
          before insert on public.platform_audit_log
          for each row
          execute function public.test_fail_user_delete_audit();
      `);

      try {
        await actAs(client, "service_role");
        expect(
          await captureRaise(client, () =>
            client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
              A.id,
              A.users.admin.id,
              platformAdminId,
            ]),
          ),
        ).toBe("SIMULATED_AUDIT_FAILURE");
      } finally {
        await actAsSuperuser(client);
        await client.query(
          `drop trigger if exists zz_test_fail_user_delete_audit on public.platform_audit_log`,
        );
        await client.query(`drop function if exists public.test_fail_user_delete_audit()`);
      }

      const { rows: profileRows } = await client.query<{ is_company_owner: boolean }>(
        `select is_company_owner from public.profiles where id = $1 and company_id = $2`,
        [A.users.admin.id, A.id],
      );
      expect(profileRows).toEqual([{ is_company_owner: true }]);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(authRows).toHaveLength(1);
    });
  });

  test("clears storage.objects.owner to null before deleting auth.users", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      const bucketId = `test-owner-delete-${randomUUID().slice(0, 8)}`;

      await actAsSuperuser(client);
      await client.query(
        `insert into storage.buckets (id, name) values ($1, $1) on conflict (id) do nothing`,
        [bucketId],
      );
      const { rows: objRows } = await client.query<{ id: string }>(
        `insert into storage.objects (bucket_id, name, owner)
         values ($1, $2, $3)
         returning id`,
        [bucketId, `file-${randomUUID().slice(0, 8)}.pdf`, A.users.admin.id],
      );
      const objectId = objRows[0].id;

      await actAs(client, "service_role");
      await client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
        A.id,
        A.users.admin.id,
        platformAdminId,
      ]);

      await actAsSuperuser(client);
      const { rows: afterObj } = await client.query<{ owner: string | null }>(
        `select owner from storage.objects where id = $1`,
        [objectId],
      );
      expect(afterObj).toEqual([{ owner: null }]);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(authRows).toHaveLength(0);
    });
  });

  test("refuses non-privileged roles that set ijary.deleting_user themselves before deleting owner profile or admin role", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await runAsCompanyService(client, A.id, async () => {
        await client.query(`select set_config('ijary.deleting_user', $1, true)`, [
          A.users.admin.id,
        ]);

        expect(
          await captureRaise(client, () =>
            client.query(`delete from public.profiles where id = $1`, [A.users.admin.id]),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");

        expect(
          await captureRaise(client, () =>
            client.query(
              `delete from public.user_roles where user_id = $1 and company_id = $2 and role = 'admin'`,
              [A.users.admin.id, A.id],
            ),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");
      });

      await runAsUser(client, A.users.admin, async () => {
        await client.query(`select set_config('ijary.deleting_user', $1, true)`, [
          A.users.admin.id,
        ]);

        await expectBlockedMutation(client, () =>
          client.query(`delete from public.profiles where id = $1`, [A.users.admin.id]),
        );

        await expectBlockedMutation(client, () =>
          client.query(
            `delete from public.user_roles where user_id = $1 and company_id = $2 and role = 'admin'`,
            [A.users.admin.id, A.id],
          ),
        );
      });

      await actAsSuperuser(client);
      const { rows: profileRows } = await client.query<{ is_company_owner: boolean }>(
        `select is_company_owner from public.profiles where id = $1 and company_id = $2`,
        [A.users.admin.id, A.id],
      );
      expect(profileRows).toEqual([{ is_company_owner: true }]);

      const { rows: roleRows } = await client.query<{ role: string }>(
        `select role from public.user_roles where user_id = $1 and company_id = $2 and role = 'admin'`,
        [A.users.admin.id, A.id],
      );
      expect(roleRows).toHaveLength(1);
    });
  });
});
