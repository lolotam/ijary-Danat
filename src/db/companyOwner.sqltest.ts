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
 * ينشئ مستخدم GoTrue وملفه الشخصي ودوره داخل الشركة لأغراض الاختبار.
 */
async function insertStaffUser(
  client: PoolClient,
  opts: {
    companyId: string;
    role: "admin" | "accountant";
    grantedBy: string | null;
    createdAt?: string;
    isActive?: boolean;
  },
): Promise<string> {
  const userId = randomUUID();
  await actAsSuperuser(client);
  await client.query(`insert into auth.users (id, email) values ($1, $2)`, [
    userId,
    `${userId}@users.local`,
  ]);
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active, created_at)
     values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()))
     on conflict (id) do update
       set company_id = excluded.company_id,
           username = excluded.username,
           display_name = excluded.display_name,
           is_active = excluded.is_active,
           created_at = excluded.created_at`,
    [
      userId,
      opts.companyId,
      `u_${userId.slice(0, 8)}`,
      "Staff",
      opts.isActive ?? true,
      opts.createdAt ?? null,
    ],
  );
  await client.query(
    `insert into public.user_roles (company_id, user_id, role, granted_by)
     values ($1, $2, $3, $4)`,
    [opts.companyId, userId, opts.role, opts.grantedBy],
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

describe("356_company_primary_owner: one primary owner per company and protection triggers", () => {
  test("unique index refuses a second primary owner in the same company", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      const err = await captureRaise(client, () =>
        client.query(`update public.profiles set is_company_owner = true where id = $1`, [
          A.users.accountant.id,
        ]),
      );
      expect(err).toMatch(/profiles_one_owner_per_company|duplicate key/i);
    });
  });

  test("company_service cannot delete, deactivate, flip owner flag, or strip/change owner admin role", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await runAsCompanyService(client, A.id, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(`delete from public.profiles where id = $1`, [A.users.admin.id]),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");

        expect(
          await captureRaise(client, () =>
            client.query(`update public.profiles set is_active = false where id = $1`, [
              A.users.admin.id,
            ]),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");

        expect(
          await captureRaise(client, () =>
            client.query(`update public.profiles set is_company_owner = false where id = $1`, [
              A.users.admin.id,
            ]),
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

        expect(
          await captureRaise(client, () =>
            client.query(
              `update public.user_roles set role = 'accountant' where user_id = $1 and company_id = $2 and role = 'admin'`,
              [A.users.admin.id, A.id],
            ),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");
      });
    });
  });

  test("authenticated admin of the same company cannot delete, deactivate, flip owner flag, or strip owner admin role", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      // RLS or the trigger may be the layer that stops each statement for `authenticated`.
      await runAsUser(client, A.users.admin, async () => {
        await expectBlockedMutation(client, () =>
          client.query(`delete from public.profiles where id = $1`, [A.users.admin.id]),
        );

        await expectBlockedMutation(client, () =>
          client.query(`update public.profiles set is_active = false where id = $1`, [
            A.users.admin.id,
          ]),
        );

        await expectBlockedMutation(client, () =>
          client.query(`update public.profiles set is_company_owner = false where id = $1`, [
            A.users.admin.id,
          ]),
        );

        await expectBlockedMutation(client, () =>
          client.query(
            `delete from public.user_roles where user_id = $1 and company_id = $2 and role = 'admin'`,
            [A.users.admin.id, A.id],
          ),
        );
      });

      await actAsSuperuser(client);
      const { rows: profileRows } = await client.query<{
        is_active: boolean;
        is_company_owner: boolean;
      }>(`select is_active, is_company_owner from public.profiles where id = $1`, [
        A.users.admin.id,
      ]);
      expect(profileRows).toEqual([{ is_active: true, is_company_owner: true }]);

      const { rows: roleRows } = await client.query<{ role: string }>(
        `select role from public.user_roles where user_id = $1 and company_id = $2 and role = 'admin'`,
        [A.users.admin.id, A.id],
      );
      expect(roleRows).toHaveLength(1);
    });
  });

  test("non-owner staff row can still be deactivated and deleted", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      await runAsCompanyService(client, A.id, async () => {
        await client.query(`update public.profiles set is_active = false where id = $1`, [
          A.users.accountant.id,
        ]);
        const { rowCount } = await client.query(`delete from public.profiles where id = $1`, [
          A.users.accountant.id,
        ]);
        expect(rowCount).toBe(1);
      });
    });
  });

  test("auth.users cascade delete without clearing owner flag fails, while service_role clear + delete succeeds", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);

      // Even as superuser (simulating GoTrue cascade), deleting auth.users
      // while is_company_owner = true is blocked by the DELETE trigger.
      await actAsSuperuser(client);
      expect(
        await captureRaise(client, () =>
          client.query(`delete from auth.users where id = $1`, [A.users.admin.id]),
        ),
      ).toBe("COMPANY_OWNER_PROTECTED");

      // service_role clears the flag first, then deletes the profile/auth user.
      await actAs(client, "service_role");
      await client.query(
        `update public.profiles set is_company_owner = false where id = $1 and company_id = $2`,
        [A.users.admin.id, A.id],
      );
      await actAsSuperuser(client);
      const { rowCount } = await client.query(`delete from auth.users where id = $1`, [
        A.users.admin.id,
      ]);
      expect(rowCount).toBe(1);
    });
  });

  test("company_service cannot insert a profile with is_company_owner = true", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const newUserId = randomUUID();
      await actAsSuperuser(client);
      await client.query(`insert into auth.users (id, email) values ($1, $2)`, [
        newUserId,
        `${newUserId}@users.local`,
      ]);

      await runAsCompanyService(client, A.id, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(
              `insert into public.profiles (id, company_id, username, display_name, is_active, is_company_owner)
               values ($1, $2, $3, $4, true, true)`,
              [newUserId, A.id, `owner_${newUserId.slice(0, 8)}`, "Injected Owner"],
            ),
          ),
        ).toBe("COMPANY_OWNER_PROTECTED");
      });
    });
  });

  test("platform_set_company_owner moves owner, writes audit atomically, enforces admin/active/company, and is service_role-only", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdmin = await insertStaffUser(client, {
        companyId: A.id,
        role: "admin",
        grantedBy: null,
      });

      // company_service and authenticated cannot execute the RPC.
      await runAsCompanyService(client, A.id, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
              A.id,
              secondAdmin,
              platformAdminId,
            ]),
          ),
        ).toMatch(/permission denied/i);
      });
      await runAsUser(client, A.users.admin, async () => {
        expect(
          await captureRaise(client, () =>
            client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
              A.id,
              secondAdmin,
              platformAdminId,
            ]),
          ),
        ).toMatch(/permission denied/i);
      });

      await actAs(client, "service_role");

      // Refuses non-admin target
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
            A.id,
            A.users.accountant.id,
            platformAdminId,
          ]),
        ),
      ).toBe("OWNER_MUST_BE_ADMIN");

      // Refuses target from another company
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
            A.id,
            B.users.admin.id,
            platformAdminId,
          ]),
        ),
      ).toBe("USER_NOT_FOUND");

      // Refuses inactive admin
      await client.query(`update public.profiles set is_active = false where id = $1`, [
        secondAdmin,
      ]);
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
            A.id,
            secondAdmin,
            platformAdminId,
          ]),
        ),
      ).toBe("OWNER_MUST_BE_ACTIVE");

      // Refuses platform-admin target
      const paProfile = await insertStaffUser(client, {
        companyId: A.id,
        role: "admin",
        grantedBy: null,
      });
      await actAsSuperuser(client);
      await client.query(
        `insert into public.platform_admins (user_id, full_name, is_active) values ($1, $2, true) on conflict do nothing`,
        [paProfile, `Platform Admin ${paProfile.slice(0, 8)}`],
      );
      await actAs(client, "service_role");
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
            A.id,
            paProfile,
            platformAdminId,
          ]),
        ),
      ).toBe("OWNER_MUST_NOT_BE_PLATFORM_ADMIN");

      // Refuses bad actor id
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3)`, [
            A.id,
            secondAdmin,
            randomUUID(),
          ]),
        ),
      ).toBe("PLATFORM_ACTOR_REQUIRED");

      // No audit row was written for any of the failed calls above.
      await actAsSuperuser(client);
      const { rows: failedAudits } = await client.query<{ id: string }>(
        `select id from public.platform_audit_log where company_id = $1 and action = 'user.owner.transfer'`,
        [A.id],
      );
      expect(failedAudits).toHaveLength(0);

      // Reactivate and transfer
      await actAs(client, "service_role");
      await client.query(`update public.profiles set is_active = true where id = $1`, [
        secondAdmin,
      ]);
      const { rows } = await client.query<{ prev: string | null }>(
        `select public.platform_set_company_owner($1, $2, $3) as prev`,
        [A.id, secondAdmin, platformAdminId],
      );
      expect(rows[0].prev).toBe(A.users.admin.id);

      await actAsSuperuser(client);
      const { rows: owners } = await client.query<{ id: string; is_company_owner: boolean }>(
        `select id, is_company_owner from public.profiles where id = any($1::uuid[]) order by id`,
        [[A.users.admin.id, secondAdmin]],
      );
      expect(owners.find((r) => r.id === A.users.admin.id)?.is_company_owner).toBe(false);
      expect(owners.find((r) => r.id === secondAdmin)?.is_company_owner).toBe(true);

      const { rows: audits } = await client.query<{
        actor_id: string | null;
        company_id: string | null;
        action: string;
        entity: string;
        entity_id: string | null;
        before: { owner_user_id: string | null } | null;
        after: { owner_user_id: string | null } | null;
      }>(
        `select actor_id, company_id, action, entity, entity_id, before, after
           from public.platform_audit_log
          where company_id = $1
            and action = 'user.owner.transfer'`,
        [A.id],
      );
      expect(audits).toEqual([
        {
          actor_id: platformAdminId,
          company_id: A.id,
          action: "user.owner.transfer",
          entity: "user",
          entity_id: secondAdmin,
          before: { owner_user_id: A.users.admin.id },
          after: { owner_user_id: secondAdmin },
        },
      ]);
    });
  });

  test("backfill prefers earliest admin granted by a platform admin, with earliest-admin fallback", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);

      // Clear any existing owner flags on A and B so we can test the backfill deterministically.
      await actAsSuperuser(client);
      await client.query(
        `update public.profiles set is_company_owner = false where company_id in ($1, $2)`,
        [A.id, B.id],
      );

      // In company A: seedTwoCompanies created A.users.admin earlier (granted_by null);
      // add a platform-granted admin created later and verify backfill picks it.
      const platformGrantedAdmin = await insertStaffUser(client, {
        companyId: A.id,
        role: "admin",
        grantedBy: platformAdminId,
        createdAt: "2026-06-01T00:00:00Z",
      });

      // In company B: add an earlier deactivated platform-granted admin and verify
      // backfill still picks active B.users.admin over the deactivated one.
      await insertStaffUser(client, {
        companyId: B.id,
        role: "admin",
        grantedBy: platformAdminId,
        createdAt: "2020-01-01T00:00:00Z",
        isActive: false,
      });

      // Exact copy of the backfill query in migration 356.
      await client.query(`
        with ranked_owners as (
          select distinct on (p.company_id)
                 p.id,
                 p.company_id
            from public.profiles p
            join public.user_roles ur
              on ur.user_id = p.id
             and ur.company_id = p.company_id
             and ur.role = 'admin'
            left join public.platform_admins pa_grant
              on pa_grant.user_id = ur.granted_by
           where p.company_id is not null
             and not exists (
               select 1
                 from public.platform_admins pa_self
                where pa_self.user_id = p.id
             )
             and not exists (
               select 1
                 from public.profiles existing
                where existing.company_id = p.company_id
                  and existing.is_company_owner
             )
           order by p.company_id, p.is_active desc, (pa_grant.user_id is not null) desc, p.created_at asc, p.id asc
        )
        update public.profiles p
           set is_company_owner = true
          from ranked_owners ro
         where p.id = ro.id
           and p.company_id = ro.company_id
      `);

      const { rows: ownerA } = await client.query<{ id: string }>(
        `select id from public.profiles where company_id = $1 and is_company_owner`,
        [A.id],
      );
      expect(ownerA.map((r) => r.id)).toEqual([platformGrantedAdmin]);

      // Company B has no platform-granted admin, so it falls back to B.users.admin.
      const { rows: ownerB } = await client.query<{ id: string }>(
        `select id from public.profiles where company_id = $1 and is_company_owner`,
        [B.id],
      );
      expect(ownerB.map((r) => r.id)).toEqual([B.users.admin.id]);
    });
  });

  test("platform_set_company_owner with p_only_if_unowned=true refuses when company already has another owner", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const platformAdminId = await seedPlatformAdmin(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      const secondAdmin = await insertStaffUser(client, {
        companyId: A.id,
        role: "admin",
        grantedBy: null,
      });

      await actAs(client, "service_role");
      expect(
        await captureRaise(client, () =>
          client.query(`select public.platform_set_company_owner($1, $2, $3, true)`, [
            A.id,
            secondAdmin,
            platformAdminId,
          ]),
        ),
      ).toBe("OWNER_ALREADY_SET");

      await actAsSuperuser(client);
      const { rows: owners } = await client.query<{ id: string; is_company_owner: boolean }>(
        `select id, is_company_owner from public.profiles where id = any($1::uuid[])`,
        [[A.users.admin.id, secondAdmin]],
      );
      expect(owners.find((r) => r.id === A.users.admin.id)?.is_company_owner).toBe(true);
      expect(owners.find((r) => r.id === secondAdmin)?.is_company_owner).toBe(false);

      const { rows: audits } = await client.query<{ id: string }>(
        `select id from public.platform_audit_log where company_id = $1 and action = 'user.owner.transfer'`,
        [A.id],
      );
      expect(audits).toHaveLength(0);
    });
  });

  test("authenticated admin cannot update owner phone, while owner updating own phone is not blocked by trigger", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await markAsOwner(client, A.id, A.users.admin.id);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set phone = '+965 5111 2222' where id = $1`, [
        A.users.admin.id,
      ]);

      const secondAdminId = await insertStaffUser(client, {
        companyId: A.id,
        role: "admin",
        grantedBy: null,
      });

      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectBlockedMutation(client, () =>
          client.query(`update public.profiles set phone = '+965 5999 0000' where id = $1`, [
            A.users.admin.id,
          ]),
        );
      });

      await actAsSuperuser(client);
      const { rows: afterOther } = await client.query<{ phone: string | null }>(
        `select phone from public.profiles where id = $1`,
        [A.users.admin.id],
      );
      expect(afterOther[0].phone).toBe("+965 5111 2222");

      await runAsUser(client, A.users.admin, async () => {
        const err = await captureRaise(client, () =>
          client.query(`update public.profiles set phone = '+965 5333 4444' where id = $1`, [
            A.users.admin.id,
          ]),
        );
        expect(err).toBeNull();
      });
    });
  });
});
