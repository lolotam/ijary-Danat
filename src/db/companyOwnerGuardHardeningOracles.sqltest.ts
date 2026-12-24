import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  actAsSuperuser,
  captureRaiseError,
  closePool,
  setCompanyClaimContext,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

interface PgErrorShape {
  code?: string;
  message: string;
}

const INS_LINK = `insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`;
const INS_ROLE = `insert into public.user_roles (company_id, user_id, role) values ($1, $2, $3::public.app_role)`;
const DEL_ROLE = `delete from public.user_roles where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;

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
 * يتحقق من رفض العبارة برسالة RLS موحّدة دون تسريب `COMPANY_REQUIRED` أو `COMPANY_OWNER_PROTECTED`.
 */
async function expectUniformRlsDenial(
  client: PoolClient,
  run: () => Promise<unknown>,
  label: string,
): Promise<void> {
  const err = await captureRaiseError(client, run);
  expect(err, `${label}: expected RLS denial`).not.toBeNull();
  const pgErr = toPgError(err);
  expect(pgErr.message, label).toMatch(/row-level security/i);
  expect(pgErr.message, label).not.toContain("COMPANY_REQUIRED");
  expect(pgErr.message, label).not.toContain("COMPANY_OWNER_PROTECTED");
}

/**
 * يتحقق من رفض العبارة بالرمز `42501` والرسالة المطلوبة.
 */
async function expectGuardError(
  client: PoolClient,
  run: () => Promise<unknown>,
  expectedMessage: string,
): Promise<void> {
  const err = await captureRaiseError(client, run);
  expect(err).not.toBeNull();
  const pgErr = toPgError(err);
  expect(pgErr.code).toBe("42501");
  expect(pgErr.message).toContain(expectedMessage);
}

/**
 * ينشئ مستخدم مصادقة وملفاً شخصياً تابعاً للشركة داخل المعاملة الحالية.
 */
async function insertBareCompanyUser(client: PoolClient, companyId: string): Promise<string> {
  const id = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [id, `${id}@oracle.local`],
  );
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active)
     values ($1, $2, $3, 'Oracle User', true)
     on conflict (id) do update
       set company_id = excluded.company_id, username = excluded.username, is_active = true`,
    [id, companyId, `oracle_${id.slice(0, 8)}`],
  );
  return id;
}

describe("358_company_owner_guard_hardening oracles: Round 1 fixes", () => {
  // Finding #2 (P2): `tg_user_tenants_protect_company_owner` must validate `new.user_id` company.
  test.each([{ caller: "authenticated_admin" as const }, { caller: "company_service" as const }])(
    "user_tenants INSERT by $caller rejects foreign-company user_id with COMPANY_REQUIRED (42501)",
    async ({ caller }) => {
      await withRollback(async (client) => {
        const { A, B } = await seedTwoCompanies(client);
        const tenantA = A.users.tenant.tenantId!;
        const foreignUserB = B.users.tenant.id;
        const exec = async () => {
          await expectGuardError(
            client,
            () => client.query(INS_LINK, [foreignUserB, tenantA]),
            "COMPANY_REQUIRED",
          );
        };
        if (caller === "authenticated_admin") {
          await runAsUser(client, A.users.admin, exec);
        } else {
          await runAsCompanyService(client, A.id, exec);
        }
      });
    },
  );

  // Finding #4 (P2): `user_roles` BEFORE INSERT gate must match `user_roles_insert_permitted`.
  test("non-admin with users.update gets uniform RLS denial when inserting admin role for any target", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(
        `insert into public.role_permissions (company_id, role, permission_code)
         values ($1, 'accountant'::public.app_role, 'users.update')
         on conflict (company_id, role, permission_code) do nothing`,
        [A.id],
      );
      const targets = [
        { label: "in-company user", userId: A.users.collector.id },
        { label: "foreign-company user", userId: B.users.collector.id },
        { label: "nonexistent user", userId: randomUUID() },
      ];
      await runAsUser(client, A.users.accountant, async () => {
        const { rows: check } = await client.query<{ can_update: boolean; is_admin: boolean }>(
          `select public.has_permission($1, 'users.update') as can_update,
                  public.has_role($1, 'admin'::public.app_role) as is_admin`,
          [A.users.accountant.id],
        );
        expect(check[0]).toEqual({ can_update: true, is_admin: false });
        for (const t of targets) {
          await expectUniformRlsDenial(
            client,
            () => client.query(INS_ROLE, [A.id, t.userId, "admin"]),
            `user_roles admin insert (${t.label})`,
          );
        }
      });
    });
  });

  // Finding #4b: unpermitted readonly caller gets uniform RLS denial across all probe shapes.
  test("readonly caller gets uniform RLS denial across foreign, nonexistent, and owner targets", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      const tenantTargets = [
        {
          label: "foreign tenant",
          userId: A.users.collector.id,
          tenantId: B.users.tenant.tenantId!,
        },
        { label: "nonexistent tenant", userId: A.users.collector.id, tenantId: randomUUID() },
        {
          label: "in-company owner/tenant",
          userId: A.users.admin.id,
          tenantId: A.users.tenant.tenantId!,
        },
      ];
      const roleTargets = [
        { label: "foreign user", userId: B.users.collector.id },
        { label: "nonexistent user", userId: randomUUID() },
        { label: "in-company owner", userId: A.users.admin.id },
      ];
      await runAsUser(client, A.users.readonly, async () => {
        for (const t of tenantTargets) {
          await expectUniformRlsDenial(
            client,
            () => client.query(INS_LINK, [t.userId, t.tenantId]),
            `user_tenants insert (${t.label})`,
          );
        }
        for (const r of roleTargets) {
          await expectUniformRlsDenial(
            client,
            () => client.query(INS_ROLE, [A.id, r.userId, "tenant"]),
            `user_roles insert (${r.label})`,
          );
        }
      });
    });
  });

  // Finding #1 (P1): `v_eff_role` alignment with `342_current_company_id_requires_aal2.sql`.
  test("postgres with company_service JWT claim can insert user_roles and user_tenants", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      const newUserId = await insertBareCompanyUser(client, A.id);
      await setCompanyClaimContext(client, A.id);

      const roleErr = await captureRaiseError(client, () =>
        client.query(INS_ROLE, [A.id, newUserId, "tenant"]),
      );
      expect(roleErr).toBeNull();
      const linkErr = await captureRaiseError(client, () =>
        client.query(INS_LINK, [newUserId, A.users.tenant.tenantId!]),
      );
      expect(linkErr).toBeNull();
    });
  });

  test("postgres with conflicting authenticated JWT claim still blocks owner tenant DELETE with COMPANY_OWNER_PROTECTED", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      await client.query(INS_ROLE, [A.id, A.users.admin.id, "tenant"]);
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ role: "authenticated", sub: A.users.collector.id }),
      ]);
      await client.query(`select set_config('ijary.deleting_user', $1, true)`, [A.users.admin.id]);

      await expectGuardError(
        client,
        () => client.query(DEL_ROLE, [A.id, A.users.admin.id]),
        "COMPANY_OWNER_PROTECTED",
      );
    });
  });
});
