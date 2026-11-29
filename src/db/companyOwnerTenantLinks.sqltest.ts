import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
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
 * ينشئ مستخدم GoTrue وملفه الشخصي بدور مدير داخل الشركة لأغراض الاختبار.
 */
async function insertAdminUser(client: PoolClient, companyId: string): Promise<string> {
  const userId = randomUUID();
  await actAsSuperuser(client);
  await client.query(`insert into auth.users (id, email) values ($1, $2)`, [
    userId,
    `${userId}@users.local`,
  ]);
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active)
     values ($1, $2, $3, 'Second Admin', true)
     on conflict (id) do update
       set company_id = excluded.company_id,
           username = excluded.username,
           display_name = excluded.display_name,
           is_active = true`,
    [userId, companyId, `admin_${userId.slice(0, 8)}`],
  );
  await client.query(
    `insert into public.user_roles (company_id, user_id, role) values ($1, $2, 'admin')`,
    [companyId, userId],
  );
  return userId;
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

describe("357_company_owner_tenant_links_and_buckets: platform_delete_company_user", () => {
  test("clears storage.buckets.owner to null before deleting auth.users", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      const bucketId = `test-bucket-owner-${randomUUID().slice(0, 8)}`;

      await actAsSuperuser(client);
      await client.query(`insert into storage.buckets (id, name, owner) values ($1, $1, $2)`, [
        bucketId,
        A.users.admin.id,
      ]);

      await actAs(client, "service_role");
      await client.query(`select public.platform_delete_company_user($1, $2, $3)`, [
        A.id,
        A.users.admin.id,
        platformAdminId,
      ]);

      await actAsSuperuser(client);
      const { rows: afterBucket } = await client.query<{ owner: string | null }>(
        `select owner from storage.buckets where id = $1`,
        [bucketId],
      );
      expect(afterBucket).toEqual([{ owner: null }]);

      const { rows: authRows } = await client.query(`select 1 from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(authRows).toHaveLength(0);
    });
  });
});

describe("357_company_owner_tenant_links_and_buckets: owner tenant_id and user_tenants protection", () => {
  test("authenticated admin cannot insert or delete user_tenants for owner, while owner and non-owner writes work", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertAdminUser(client, A.id);
      const tenantId = A.users.tenant.tenantId!;

      // Another admin cannot insert a user_tenants row for the owner.
      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectBlockedMutation(client, () =>
          client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
            A.users.admin.id,
            tenantId,
          ]),
        );
      });

      await actAsSuperuser(client);
      const { rows: afterBlockedInsert } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.admin.id, tenantId],
      );
      expect(afterBlockedInsert).toHaveLength(0);

      // Owner inserting a user_tenants row for themself is not refused by the trigger.
      await runAsUser(client, A.users.admin, async () => {
        const err = await captureRaise(client, () =>
          client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
            A.users.admin.id,
            tenantId,
          ]),
        );
        expect(err).toBeNull();
      });

      // Another admin cannot delete the owner's user_tenants row, but can write for a non-owner.
      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectBlockedMutation(client, () =>
          client.query(`delete from public.user_tenants where user_id = $1 and tenant_id = $2`, [
            A.users.admin.id,
            tenantId,
          ]),
        );

        const nonOwnerErr = await captureRaise(client, () =>
          client.query(`insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`, [
            A.users.accountant.id,
            tenantId,
          ]),
        );
        expect(nonOwnerErr).toBeNull();
      });

      await actAsSuperuser(client);
      const { rows: ownerLinks } = await client.query(
        `select 1 from public.user_tenants where user_id = $1 and tenant_id = $2`,
        [A.users.admin.id, tenantId],
      );
      expect(ownerLinks).toHaveLength(1);
    });
  });

  test("authenticated admin cannot update owner tenant_id", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdminId = await insertAdminUser(client, A.id);
      const tenantId = A.users.tenant.tenantId!;

      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectBlockedMutation(client, () =>
          client.query(`update public.profiles set tenant_id = $1 where id = $2`, [
            tenantId,
            A.users.admin.id,
          ]),
        );
      });

      await actAsSuperuser(client);
      const { rows } = await client.query<{ tenant_id: string | null }>(
        `select tenant_id from public.profiles where id = $1`,
        [A.users.admin.id],
      );
      expect(rows[0].tenant_id).toBeNull();
    });
  });
});
