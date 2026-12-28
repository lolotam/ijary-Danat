import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaiseError, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

interface PgErrorShape {
  code?: string;
  message: string;
}

const INS_ROLE = `insert into public.user_roles (company_id, user_id, role) values ($1, $2, $3::public.app_role)`;
const GRANT_USERS_UPDATE = `insert into public.role_permissions (company_id, role, permission_code)
  values ($1, 'accountant'::public.app_role, 'users.update')
  on conflict (company_id, role, permission_code) do nothing`;

/**
 * يستخرج رمز SQLSTATE ونص الخطأ من استثناء PostgreSQL.
 */
function toPgError(err: unknown): PgErrorShape {
  if (err instanceof Error) {
    return { code: (err as Error & { code?: string }).code, message: err.message };
  }
  return { message: String(err) };
}

/**
 * يضبط سقف الموظفين النشطين للشركة بصلاحية المشرف لوضع الشركة عند حدها بالضبط.
 */
async function setMaxStaffUsers(
  client: PoolClient,
  companyId: string,
  maxStaffUsers: number,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.company_limits (company_id, max_staff_users)
     values ($1, $2)
     on conflict (company_id) do update set max_staff_users = excluded.max_staff_users`,
    [companyId, maxStaffUsers],
  );
}

/**
 * ينشئ مستخدم مصادقة مع ملف شخصي نشط بلا دور بعد، ليطابق مسار بلوغ `enforce_staff_limit`.
 *
 * `seedTwoCompanies` already seeds 4 active staff roles (`admin`, `accountant`,
 * `collector`, `readonly`). A roleless active profile keeps `v_count = 4` when
 * testing `max_staff_users = 4`, because `enforce_staff_limit` excludes `_user_id`.
 */
async function insertActiveProfileWithoutRole(
  client: PoolClient,
  companyId: string,
): Promise<string> {
  const userId = randomUUID();
  const email = `${userId}@auth.ijary.invalid`;
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [userId, email],
  );
  await client.query(
    `insert into public.profiles (id, company_id, username, email, is_active)
     values ($1, $2, $3, $4, true)
     on conflict (id) do update
       set company_id = excluded.company_id,
           username = excluded.username,
           email = excluded.email,
           is_active = true`,
    [userId, companyId, `staff_${userId.slice(0, 8)}`, email],
  );
  return userId;
}

/**
 * يتحقق من رفض RLS الموحّد (`42501`) دون تسريب `LIMIT_STAFF` أو أخطاء الحراس الداخلية.
 */
async function expectUniformRlsDenial(
  client: PoolClient,
  run: () => Promise<unknown>,
  label: string,
): Promise<void> {
  const err = await captureRaiseError(client, run);
  expect(err, `${label}: expected uniform RLS denial`).not.toBeNull();
  const pgErr = toPgError(err);
  expect(pgErr.code, label).toBe("42501");
  expect(pgErr.message, label).toMatch(/row-level security/i);
  expect(pgErr.message, label).not.toContain("LIMIT_STAFF");
  expect(pgErr.message, label).not.toContain("COMPANY_REQUIRED");
  expect(pgErr.message, label).not.toContain("COMPANY_OWNER_PROTECTED");
}

/**
 * يتحقق من رفض الإدراج برسالة `LIMIT_STAFF` ورمز `P0001` للمستدعي المخوّل عند بلوغ الحد.
 */
async function expectLimitStaffError(
  client: PoolClient,
  run: () => Promise<unknown>,
  label: string,
): Promise<void> {
  const err = await captureRaiseError(client, run);
  expect(err, `${label}: expected LIMIT_STAFF`).not.toBeNull();
  const pgErr = toPgError(err);
  expect(pgErr.code, label).toBe("P0001");
  expect(pgErr.message, label).toContain("LIMIT_STAFF");
}

describe("issue #33 - user_roles authorization runs before staff limit", () => {
  // Regression for https://github.com/lolotam/ijary-Danat/issues/33:
  // At `max_staff_users`, unauthorized callers must receive the uniform RLS
  // denial (`42501`) matching `user_roles_insert_permitted` (migration 256)
  // rather than leaking `LIMIT_STAFF` (`P0001`) from `company_staff_limit_user_role`.
  test.each([
    {
      caller: "readonly" as const,
      roleToGrant: "collector" as const,
      target: "active-profile" as const,
    },
    {
      caller: "readonly" as const,
      roleToGrant: "collector" as const,
      target: "nonexistent" as const,
    },
    {
      caller: "accountant" as const,
      roleToGrant: "admin" as const,
      target: "active-profile" as const,
    },
    {
      caller: "accountant" as const,
      roleToGrant: "admin" as const,
      target: "nonexistent" as const,
    },
  ])(
    "unauthorized $caller inserting $roleToGrant for $target target at max_staff_users gets uniform RLS 42501",
    async ({ caller, roleToGrant, target }) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);
        await setMaxStaffUsers(client, A.id, 4);

        const targetUserId =
          target === "active-profile"
            ? await insertActiveProfileWithoutRole(client, A.id)
            : randomUUID();

        if (caller === "accountant") {
          await client.query(GRANT_USERS_UPDATE, [A.id]);
        }

        await runAsUser(client, A.users[caller], async () => {
          if (caller === "accountant") {
            const { rows } = await client.query<{ can_update: boolean; is_admin: boolean }>(
              `select public.has_permission($1, 'users.update') as can_update,
                      public.has_role($1, 'admin'::public.app_role) as is_admin`,
              [A.users.accountant.id],
            );
            expect(rows[0]).toEqual({ can_update: true, is_admin: false });
          }

          await expectUniformRlsDenial(
            client,
            () => client.query(INS_ROLE, [A.id, targetUserId, roleToGrant]),
            `${caller} inserting ${roleToGrant} (${target}) at max_staff_users`,
          );
        });

        await actAsSuperuser(client);
        const {
          rows: [{ count }],
        } = await client.query<{ count: number }>(
          `select count(*)::int as count from public.user_roles where company_id = $1 and user_id = $2`,
          [A.id, targetUserId],
        );
        expect(count).toBe(0);
      });
    },
  );

  // Authorized callers (admin, non-admin with users.update granting a non-admin
  // staff role, and company_service) still hit LIMIT_STAFF at the ceiling,
  // while company_service can still insert the exempt 'tenant' role.
  test("authorized callers still hit LIMIT_STAFF at max_staff_users and company_service keeps tenant role path", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await setMaxStaffUsers(client, A.id, 4);
      const candidateId = await insertActiveProfileWithoutRole(client, A.id);
      await client.query(GRANT_USERS_UPDATE, [A.id]);

      await runAsUser(client, A.users.admin, async () => {
        await expectLimitStaffError(
          client,
          () => client.query(INS_ROLE, [A.id, candidateId, "collector"]),
          "admin inserting collector at max_staff_users",
        );
      });

      await runAsUser(client, A.users.accountant, async () => {
        await expectLimitStaffError(
          client,
          () => client.query(INS_ROLE, [A.id, candidateId, "collector"]),
          "accountant with users.update inserting collector at max_staff_users",
        );
      });

      await runAsCompanyService(client, A.id, async () => {
        await expectLimitStaffError(
          client,
          () => client.query(INS_ROLE, [A.id, candidateId, "collector"]),
          "company_service inserting collector at max_staff_users",
        );

        const tenantRoleErr = await captureRaiseError(client, () =>
          client.query(INS_ROLE, [A.id, candidateId, "tenant"]),
        );
        expect(tenantRoleErr).toBeNull();
      });

      await actAsSuperuser(client);
      const { rows } = await client.query<{ role: string }>(
        `select role::text from public.user_roles where company_id = $1 and user_id = $2`,
        [A.id, candidateId],
      );
      expect(rows).toEqual([{ role: "tenant" }]);
    });
  });
});
