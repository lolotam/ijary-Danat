import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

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
 * ينشئ مستخدم GoTrue وملفه الشخصي بدور موظف داخل الشركة لأغراض الاختبار.
 */
async function insertStaffUser(
  client: PoolClient,
  companyId: string,
  role: "admin" | "accountant" | "collector" | "readonly" = "admin",
): Promise<string> {
  const userId = randomUUID();
  await actAsSuperuser(client);
  await client.query(`insert into auth.users (id, email) values ($1, $2)`, [
    userId,
    `${userId}@users.local`,
  ]);
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active)
     values ($1, $2, $3, $4, true)
     on conflict (id) do update
       set company_id = excluded.company_id,
           username = excluded.username,
           display_name = excluded.display_name,
           is_active = true`,
    [userId, companyId, `${role}_${userId.slice(0, 8)}`, `Test ${role}`],
  );
  await client.query(
    `insert into public.user_roles (company_id, user_id, role) values ($1, $2, $3::public.app_role)`,
    [companyId, userId, role],
  );
  return userId;
}

/**
 * ينشئ صف مستأجر جديداً غير مرتبط بأي حساب بوابة داخل الشركة.
 */
async function insertUnlinkedTenant(client: PoolClient, companyId: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  await actAsSuperuser(client);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name, lifecycle)
     values ($1, $2, $3, 'active'::public.tenant_lifecycle)
     returning id`,
    [`T-UNLINKED-${tag}`, companyId, `مستأجر غير مرتبط ${tag}`],
  );
  return rows[0].id;
}

/**
 * ينفّذ عبارة تعديل داخل نقطة حفظ ويؤكد رفضها بالخطأ الدقيق `COMPANY_OWNER_PROTECTED`.
 */
async function expectOwnerProtected(
  client: PoolClient,
  run: () => Promise<unknown>,
): Promise<void> {
  const err = await captureRaise(client, run);
  expect(err).toBe("COMPANY_OWNER_PROTECTED");
}

describe("358_company_owner_guard_hardening: owner protection hardening", () => {
  test("authenticated admin cannot update user_tenants onto or off owner, while non-owner update works", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");
      const tenantId = A.users.tenant.tenantId!;
      const secondTenantId = await insertUnlinkedTenant(client, A.id);

      await actAsSuperuser(client);
      await client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
        A.users.accountant.id,
        tenantId,
      ]);
      await client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
        A.users.admin.id,
        secondTenantId,
      ]);

      await runAsUser(client, { id: secondAdminId }, async () => {
        // Moving a non-owner's link onto the owner is refused with COMPANY_OWNER_PROTECTED.
        await expectOwnerProtected(client, () =>
          client.query(
            `update public.user_tenants set user_id = $1 where user_id = $2 and tenant_id = $3`,
            [A.users.admin.id, A.users.accountant.id, tenantId],
          ),
        );

        // Moving the owner's link off the owner to another user is also refused.
        await expectOwnerProtected(client, () =>
          client.query(
            `update public.user_tenants set user_id = $1 where user_id = $2 and tenant_id = $3`,
            [A.users.accountant.id, A.users.admin.id, secondTenantId],
          ),
        );

        // Moving a non-owner's link to another non-owner succeeds.
        const nonOwnerResult = await client.query(
          `update public.user_tenants set user_id = $1 where user_id = $2 and tenant_id = $3`,
          [A.users.collector.id, A.users.accountant.id, tenantId],
        );
        expect(nonOwnerResult.rowCount).toBe(1);
      });

      await actAsSuperuser(client);
      const { rows: ownerLinks } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.admin.id, secondTenantId],
      );
      expect(ownerLinks).toHaveLength(1);

      const { rows: movedLinks } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.collector.id, tenantId],
      );
      expect(movedLinks).toHaveLength(1);
    });
  });

  test("staff with users.assign_tenants but without users.read cannot insert or delete user_tenants for owner, while non-owner write works", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const assignOnlyStaffId = await insertStaffUser(client, A.id, "collector");
      const tenantId = A.users.tenant.tenantId!;

      // Grant `users.assign_tenants` and ensure `users.read` is absent on `collector` in company A.
      await actAsSuperuser(client);
      await client.query(
        `delete from public.role_permissions
          where company_id = $1
            and role = 'collector'::public.app_role
            and permission_code = 'users.read'`,
        [A.id],
      );
      await client.query(
        `insert into public.role_permissions (company_id, role, permission_code)
         values ($1, 'collector'::public.app_role, 'users.assign_tenants')
         on conflict (company_id, role, permission_code) do nothing`,
        [A.id],
      );

      // Confirm permissions and that the staff user cannot read the owner's profile via RLS.
      await runAsUser(client, { id: assignOnlyStaffId }, async () => {
        const { rows: permRows } = await client.query<{
          can_assign: boolean;
          can_read_users: boolean;
        }>(
          `select public.has_permission($1, 'users.assign_tenants') as can_assign,
                  public.has_permission($1, 'users.read') as can_read_users`,
          [assignOnlyStaffId],
        );
        expect(permRows[0]).toEqual({ can_assign: true, can_read_users: false });

        const { rows: visibleOwnerProfiles } = await client.query(
          `select 1 from public.profiles where id = $1`,
          [A.users.admin.id],
        );
        expect(visibleOwnerProfiles).toHaveLength(0);

        await expectOwnerProtected(client, () =>
          client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
            A.users.admin.id,
            tenantId,
          ]),
        );
      });

      // Seed an owner link as the owner themselves, then verify the assign-only staff user cannot delete it,
      // while still being able to insert and delete a user_tenants row for a non-owner.
      await runAsUser(client, A.users.admin, async () => {
        const err = await captureRaise(client, () =>
          client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
            A.users.admin.id,
            tenantId,
          ]),
        );
        expect(err).toBeNull();
      });

      await runAsUser(client, { id: assignOnlyStaffId }, async () => {
        await expectOwnerProtected(client, () =>
          client.query(`delete from public.user_tenants where user_id = $1 and tenant_id = $2`, [
            A.users.admin.id,
            tenantId,
          ]),
        );

        const nonOwnerInsertResult = await client.query(
          `insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`,
          [A.users.accountant.id, tenantId],
        );
        expect(nonOwnerInsertResult.rowCount).toBe(1);

        const nonOwnerDeleteResult = await client.query(
          `delete from public.user_tenants where user_id = $1 and tenant_id = $2`,
          [A.users.accountant.id, tenantId],
        );
        expect(nonOwnerDeleteResult.rowCount).toBe(1);
      });

      await actAsSuperuser(client);
      const { rows: ownerLinks } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.admin.id, tenantId],
      );
      expect(ownerLinks).toHaveLength(1);

      const { rows: accountantLinks } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.accountant.id, tenantId],
      );
      expect(accountantLinks).toHaveLength(0);
    });
  });

  test("user_roles insert of tenant for owner is refused for another admin, while non-owner and owner self-grant succeed", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");

      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectOwnerProtected(client, () =>
          client.query(
            `insert into public.user_roles (company_id, user_id, role)
             values ($1, $2, 'tenant'::public.app_role)`,
            [A.id, A.users.admin.id],
          ),
        );

        const nonOwnerResult = await client.query(
          `insert into public.user_roles (company_id, user_id, role)
           values ($1, $2, 'tenant'::public.app_role)`,
          [A.id, A.users.accountant.id],
        );
        expect(nonOwnerResult.rowCount).toBe(1);
      });

      await runAsUser(client, A.users.admin, async () => {
        const selfGrantErr = await captureRaise(client, () =>
          client.query(
            `insert into public.user_roles (company_id, user_id, role)
             values ($1, $2, 'tenant'::public.app_role)`,
            [A.id, A.users.admin.id],
          ),
        );
        expect(selfGrantErr).toBeNull();
      });

      await actAsSuperuser(client);
      const { rows } = await client.query<{ user_id: string }>(
        `select user_id from public.user_roles
          where company_id = $1 and role = 'tenant'::public.app_role
            and user_id in ($2, $3)
          order by user_id`,
        [A.id, A.users.admin.id, A.users.accountant.id],
      );
      expect(rows).toHaveLength(2);
    });
  });

  test("user_roles delete of tenant for owner is refused for another admin, while non-owner and owner self-delete succeed", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");

      await actAsSuperuser(client);
      await client.query(
        `insert into public.user_roles (company_id, user_id, role)
         values ($1, $2, 'tenant'::public.app_role),
                ($1, $3, 'tenant'::public.app_role)`,
        [A.id, A.users.admin.id, A.users.accountant.id],
      );

      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectOwnerProtected(client, () =>
          client.query(
            `delete from public.user_roles
              where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`,
            [A.id, A.users.admin.id],
          ),
        );

        const nonOwnerResult = await client.query(
          `delete from public.user_roles
            where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`,
          [A.id, A.users.accountant.id],
        );
        expect(nonOwnerResult.rowCount).toBe(1);
      });

      await runAsUser(client, A.users.admin, async () => {
        const selfDeleteErr = await captureRaise(client, () =>
          client.query(
            `delete from public.user_roles
              where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`,
            [A.id, A.users.admin.id],
          ),
        );
        expect(selfDeleteErr).toBeNull();
      });

      await actAsSuperuser(client);
      const { rows } = await client.query<{ user_id: string }>(
        `select user_id from public.user_roles
          where company_id = $1 and role = 'tenant'::public.app_role
            and user_id in ($2, $3)`,
        [A.id, A.users.admin.id, A.users.accountant.id],
      );
      expect(rows).toHaveLength(0);
    });
  });

  test("authenticated admin cannot update owner profiles.tenant_id to an unlinked renter, while non-owner update works", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");
      const unlinkedTenantId = await insertUnlinkedTenant(client, A.id);

      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectOwnerProtected(client, () =>
          client.query(`update public.profiles set tenant_id = $1 where id = $2`, [
            unlinkedTenantId,
            A.users.admin.id,
          ]),
        );

        const nonOwnerResult = await client.query(
          `update public.profiles set tenant_id = $1 where id = $2`,
          [unlinkedTenantId, A.users.accountant.id],
        );
        expect(nonOwnerResult.rowCount).toBe(1);
      });

      await actAsSuperuser(client);
      const { rows: ownerRows } = await client.query<{ tenant_id: string | null }>(
        `select tenant_id from public.profiles where id = $1`,
        [A.users.admin.id],
      );
      expect(ownerRows[0].tenant_id).toBeNull();

      const { rows: accountantRows } = await client.query<{ tenant_id: string | null }>(
        `select tenant_id from public.profiles where id = $1`,
        [A.users.accountant.id],
      );
      expect(accountantRows[0].tenant_id).toBe(unlinkedTenantId);
    });
  });
});
