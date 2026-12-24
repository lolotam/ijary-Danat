import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/** روابط المستأجر المرصودة لحساب واحد: رابط البوابة وعدد ارتباطات `user_tenants`. */
interface RenterLinks {
  portalTenantId: string | null;
  linkCount: number;
}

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
 * ينشئ صف ارتباط بين حساب بوابة وسجل مستأجر داخل الشركة نفسها.
 */
async function linkRenter(
  client: PoolClient,
  companyId: string,
  userId: string,
  tenantId: string,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.user_tenants (company_id, user_id, tenant_id) values ($1, $2, $3)`,
    [companyId, userId, tenantId],
  );
}

/**
 * يقرأ رابط البوابة وعدد ارتباطات المستأجر لحساب واحد داخل شركة محددة.
 */
async function readRenterLinks(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<RenterLinks> {
  await actAsSuperuser(client);
  const { rows: profileRows } = await client.query<{ tenant_id: string | null }>(
    `select tenant_id from public.profiles where id = $1 and company_id = $2`,
    [userId, companyId],
  );
  const { rows: linkRows } = await client.query<{ link_count: string }>(
    `select count(*)::text as link_count
       from public.user_tenants
      where user_id = $1 and company_id = $2`,
    [userId, companyId],
  );
  return {
    portalTenantId: profileRows[0]?.tenant_id ?? null,
    linkCount: Number(linkRows[0]?.link_count ?? "0"),
  };
}

/**
 * ينشئ سجل مستأجر جديداً داخل الشركة ليرتبط به حساب بوابة.
 */
async function insertTenantRow(client: PoolClient, companyId: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  await actAsSuperuser(client);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name, lifecycle)
     values ($1, $2, $3, 'active'::public.tenant_lifecycle)
     returning id`,
    [`T-LINK-${tag}`, companyId, `مستأجر ${tag}`],
  );
  return rows[0].id;
}

/**
 * يمنح مستخدماً دوراً إضافياً داخل الشركة بصلاحية الخادم.
 */
async function grantRole(
  client: PoolClient,
  companyId: string,
  userId: string,
  role: "tenant" | "accountant",
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.user_roles (company_id, user_id, role)
     values ($1, $2, $3::public.app_role)`,
    [companyId, userId, role],
  );
}

/**
 * يحذف صف دور مستخدم داخل نقطة حفظ ويعيد عدد الصفوف المحذوفة ورسالة الخطأ إن فشلت.
 *
 * The row count matters as much as the error: an RLS policy that filters the
 * row out deletes nothing and reports no error, so a test that only checks
 * "no error raised" would pass against a delete that never happened.
 */
async function deleteRoleRow(
  client: PoolClient,
  companyId: string,
  userId: string,
  role: "tenant" | "accountant",
): Promise<{ deleted: number | null; error: string | null }> {
  let deleted: number | null = null;
  const error = await captureRaise(client, async () => {
    const result = await client.query(
      `delete from public.user_roles
        where company_id = $1 and user_id = $2 and role = $3::public.app_role`,
      [companyId, userId, role],
    );
    deleted = result.rowCount;
  });
  return { deleted, error };
}

describe("359_user_roles_tenant_link_cleanup: renter links follow the tenant role", () => {
  test("deleting the tenant role row as a company admin clears the renter links", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await linkRenter(client, A.id, renter.id, tenantId);

      expect(await readRenterLinks(client, A.id, renter.id)).toEqual({
        portalTenantId: tenantId,
        linkCount: 1,
      });

      await runAsUser(client, A.users.admin, async () => {
        const { deleted, error } = await deleteRoleRow(client, A.id, renter.id, "tenant");
        expect(error).toBeNull();
        expect(deleted).toBe(1);
      });

      expect(await readRenterLinks(client, A.id, renter.id)).toEqual({
        portalTenantId: null,
        linkCount: 0,
      });
    });
  });

  test("changing the tenant role to another role as the server role clears the renter links", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      await linkRenter(client, A.id, renter.id, renter.tenantId!);

      await runAsCompanyService(client, A.id, async () => {
        const error = await captureRaise(client, () =>
          client.query(
            `update public.user_roles
                set role = 'readonly'::public.app_role
              where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`,
            [A.id, renter.id],
          ),
        );
        expect(error).toBeNull();
      });

      expect(await readRenterLinks(client, A.id, renter.id)).toEqual({
        portalTenantId: null,
        linkCount: 0,
      });
    });
  });

  test("deleting a staff role row leaves the links of a user who still holds the tenant role", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await linkRenter(client, A.id, renter.id, tenantId);
      await grantRole(client, A.id, renter.id, "accountant");

      await runAsUser(client, A.users.admin, async () => {
        const { deleted, error } = await deleteRoleRow(client, A.id, renter.id, "accountant");
        expect(error).toBeNull();
        expect(deleted).toBe(1);
      });

      // The renter role row is still there, so the links it justifies stay.
      expect(await readRenterLinks(client, A.id, renter.id)).toEqual({
        portalTenantId: tenantId,
        linkCount: 1,
      });
    });
  });

  test("cleaning one company leaves another company's renter links untouched", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await linkRenter(client, A.id, A.users.tenant.id, A.users.tenant.tenantId!);
      await linkRenter(client, B.id, B.users.tenant.id, B.users.tenant.tenantId!);

      await runAsUser(client, B.users.admin, async () => {
        const { deleted, error } = await deleteRoleRow(client, B.id, B.users.tenant.id, "tenant");
        expect(error).toBeNull();
        expect(deleted).toBe(1);
      });

      expect(await readRenterLinks(client, B.id, B.users.tenant.id)).toEqual({
        portalTenantId: null,
        linkCount: 0,
      });
      expect(await readRenterLinks(client, A.id, A.users.tenant.id)).toEqual({
        portalTenantId: A.users.tenant.tenantId,
        linkCount: 1,
      });
    });
  });

  test("the platform user deletion marker keeps the renter links in place", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await linkRenter(client, A.id, renter.id, tenantId);

      await actAsSuperuser(client);
      await client.query(`select set_config('ijary.deleting_user', $1, true)`, [renter.id]);
      const { deleted, error } = await deleteRoleRow(client, A.id, renter.id, "tenant");
      expect(error).toBeNull();
      expect(deleted).toBe(1);

      expect(await readRenterLinks(client, A.id, renter.id)).toEqual({
        portalTenantId: tenantId,
        linkCount: 1,
      });
    });
  });

  test("the company owner revoking their own tenant role clears the links without an error", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const owner = A.users.admin;
      await markAsOwner(client, A.id, owner.id);

      const ownerTenantId = await insertTenantRow(client, A.id);
      await actAsSuperuser(client);
      await client.query(
        `update public.profiles set tenant_id = $1 where id = $2 and company_id = $3`,
        [ownerTenantId, owner.id, A.id],
      );
      await grantRole(client, A.id, owner.id, "tenant");
      await linkRenter(client, A.id, owner.id, ownerTenantId);

      await runAsUser(client, owner, async () => {
        const { deleted, error } = await deleteRoleRow(client, A.id, owner.id, "tenant");
        expect(error).toBeNull();
        expect(deleted).toBe(1);
      });

      expect(await readRenterLinks(client, A.id, owner.id)).toEqual({
        portalTenantId: null,
        linkCount: 0,
      });
    });
  });
});
