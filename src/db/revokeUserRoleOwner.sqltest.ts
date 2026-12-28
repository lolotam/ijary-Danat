import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaiseError, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

interface RevokeRpcResult {
  revoked: boolean;
  clearedTenantLink: boolean;
  removedAssignments: number;
}
interface PgErrorShape {
  code?: string;
  message: string;
}
interface RevokeOutcome {
  result: RevokeRpcResult | null;
  error: PgErrorShape | null;
}
interface RoleState {
  hasRole: boolean;
  portalTenantId: string | null;
  assignmentCount: number;
}
interface RevokeAuditRow {
  actor_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  result: string | null;
}

const REVOKE_RPC = `select public.revoke_user_role($1, $2::public.app_role) as result`;
const REVOKE_AUDIT_ACTION = "user.role.revoke";
const TEST_OWNER_ROLE_SELECT_POLICY = "zz_test_read_owner_admin_role";

/** يستخرج رمز SQLSTATE ونص الخطأ من استثناء PostgreSQL. */
function toPgError(error: unknown): PgErrorShape {
  if (error instanceof Error) {
    return { code: (error as Error & { code?: string }).code, message: error.message };
  }
  return { message: String(error) };
}

/** يعلّم مستخدماً كمالكٍ أساسي للشركة داخل الاختبار بصلاحية الخادم. */
async function markAsOwner(client: PoolClient, companyId: string, userId: string): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `update public.profiles set is_company_owner = true where id = $1 and company_id = $2`,
    [userId, companyId],
  );
}

/** ينشئ مستخدم GoTrue وملفه الشخصي ودوره داخل الشركة لأغراض الاختبار. */
async function insertStaffUser(
  client: PoolClient,
  companyId: string,
  role: "admin" | "collector",
): Promise<string> {
  const userId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [userId, `${userId}@auth.ijary.invalid`],
  );
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active, is_company_owner)
     values ($1, $2, $3, $4, true, false)
     on conflict (id) do update
       set company_id = excluded.company_id, username = excluded.username,
           display_name = excluded.display_name, is_active = true, is_company_owner = false`,
    [userId, companyId, `${role}_${userId.slice(0, 8)}`, `Test ${role}`],
  );
  await client.query(
    `insert into public.user_roles (company_id, user_id, role)
     values ($1, $2, $3::public.app_role) on conflict do nothing`,
    [companyId, userId, role],
  );
  return userId;
}

/** ينشئ سجل مستأجر مستقل داخل الشركة لربط حساب المالك دون تعارض مع مستأجر العينة. */
async function insertTenant(client: PoolClient, companyId: string, label: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name, lifecycle)
     values ($1, $2, $3, 'active'::public.tenant_lifecycle) returning id`,
    [`T-OWN-${label}-${tag}`, companyId, `مستأجر ${label} ${tag}`],
  );
  return rows[0].id;
}

/** يمنح دور المستأجر للمالك داخل الشركة بصلاحية الخادم. */
async function grantTenantRole(
  client: PoolClient,
  companyId: string,
  userId: string,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.user_roles (company_id, user_id, role)
     values ($1, $2, 'tenant'::public.app_role) on conflict do nothing`,
    [companyId, userId],
  );
}

/** يربط حساب المالك بسجل مستأجر مستقل ومؤشر بوابة المستأجر بصلاحية الخادم. */
async function linkOwnerTenant(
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
  await client.query(
    `update public.profiles set tenant_id = $1 where id = $2 and company_id = $3`,
    [tenantId, userId, companyId],
  );
}

/** يقرأ حالة الدور وروابط المستأجر لحساب داخل الشركة للتحقق من النتيجة أو التراجع. */
async function readRoleState(
  client: PoolClient,
  companyId: string,
  userId: string,
  role: string,
): Promise<RoleState> {
  await actAsSuperuser(client);
  const roleRes = await client.query(
    `select 1 from public.user_roles
      where company_id = $1 and user_id = $2 and role = $3::public.app_role`,
    [companyId, userId, role],
  );
  const profileRes = await client.query<{ tenant_id: string | null }>(
    `select tenant_id from public.profiles where id = $1 and company_id = $2`,
    [userId, companyId],
  );
  const linksRes = await client.query<{ n: number }>(
    `select count(*)::int as n from public.user_tenants where company_id = $1 and user_id = $2`,
    [companyId, userId],
  );
  return {
    hasRole: (roleRes.rowCount ?? 0) === 1,
    portalTenantId: profileRes.rows[0]?.tenant_id ?? null,
    assignmentCount: linksRes.rows[0]?.n ?? 0,
  };
}

/** يقرأ صفوف التدقيق المسجلة لعملية سحب الدور لمستخدم داخل شركة محددة. */
async function readRevokeAudits(
  client: PoolClient,
  companyId: string,
  entityId: string,
): Promise<RevokeAuditRow[]> {
  await actAsSuperuser(client);
  const { rows } = await client.query<RevokeAuditRow>(
    `select actor_id, entity_type, entity_id, before, after, result
       from public.audit_logs
      where company_id = $1 and action = $2 and entity_id = $3
      order by created_at asc`,
    [companyId, REVOKE_AUDIT_ACTION, entityId],
  );
  return rows;
}

/** ينفّذ `revoke_user_role` ضمن جلسة `authenticated` الحالية ويعيد النتيجة أو الخطأ. */
async function callRevokeRpc(
  client: PoolClient,
  targetUserId: string,
  role: string,
): Promise<RevokeOutcome> {
  let result: RevokeRpcResult | null = null;
  const err = await captureRaiseError(client, async () => {
    const res = await client.query<{ result: RevokeRpcResult }>(REVOKE_RPC, [targetUserId, role]);
    result = res.rows[0]?.result ?? null;
  });
  return { result, error: err === null ? null : toPgError(err) };
}

/** يشغّل `revoke_user_role` نيابة عن مستخدم معين ويعيد النتيجة أو الخطأ. */
async function revokeAsUser(
  client: PoolClient,
  actor: { id: string },
  targetUserId: string,
  role: string,
): Promise<RevokeOutcome> {
  let outcome: RevokeOutcome = { result: null, error: null };
  await runAsUser(client, actor, async () => {
    outcome = await callRevokeRpc(client, targetUserId, role);
  });
  return outcome;
}

describe("public.revoke_user_role owner guard (#32 / 362)", () => {
  test("blocks direct admin delete via guard 362 without users.read, returns P0002 for missing tenant role, and keeps owner self-revoke", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const ownerId = A.users.admin.id;
      const ownerTenantId = await insertTenant(client, A.id, "guard");
      await markAsOwner(client, A.id, ownerId);

      const deleteOnlyStaffId = await insertStaffUser(client, A.id, "collector");
      await client.query(
        `delete from public.role_permissions
          where company_id = $1 and role = 'collector'::public.app_role and permission_code = 'users.read'`,
        [A.id],
      );
      await client.query(
        `insert into public.role_permissions (company_id, role, permission_code)
         values ($1, 'collector'::public.app_role, 'users.delete') on conflict do nothing`,
        [A.id],
      );

      // إثبات انعدام رؤية الملف الشخصي ودور المالك قبل أي سياسة اختبارية، ورفض الدور الغائب بـ P0002.
      await runAsUser(client, { id: deleteOnlyStaffId }, async () => {
        const { rows: perms } = await client.query<{ can_del: boolean; can_read: boolean }>(
          `select public.has_permission($1, 'users.delete') as can_del,
                  public.has_permission($1, 'users.read') as can_read`,
          [deleteOnlyStaffId],
        );
        expect(perms[0]).toEqual({ can_del: true, can_read: false });
        const visibleOwner = await client.query(`select 1 from public.profiles where id = $1`, [
          ownerId,
        ]);
        expect(visibleOwner.rowCount).toBe(0);
        const visibleOwnerRoles = await client.query(
          `select 1 from public.user_roles where user_id = $1`,
          [ownerId],
        );
        expect(visibleOwnerRoles.rowCount).toBe(0);

        const missingTenant = await callRevokeRpc(client, ownerId, "tenant");
        expect(missingTenant.result).toBeNull();
        expect(missingTenant.error).toMatchObject({
          code: "P0002",
          message: expect.stringMatching(/not found/i),
        });
      });

      // سياسة SELECT تجريبية مؤقتة داخل المعاملة لعزل صف admin فقط لهذا الفاعل دون كشف profiles.
      await actAsSuperuser(client);
      await client.query(`
        create policy ${TEST_OWNER_ROLE_SELECT_POLICY} on public.user_roles
          for select to authenticated
          using (
            company_id = '${A.id}'::uuid
            and user_id = '${ownerId}'::uuid
            and role = 'admin'::public.app_role
            and (select auth.uid()) = '${deleteOnlyStaffId}'::uuid
          )
      `);

      await runAsUser(client, { id: deleteOnlyStaffId }, async () => {
        const visibleOwner = await client.query(`select 1 from public.profiles where id = $1`, [
          ownerId,
        ]);
        expect(visibleOwner.rowCount).toBe(0);

        const directErr = await captureRaiseError(client, () =>
          client.query(
            `delete from public.user_roles
              where company_id = $1 and user_id = $2 and role = 'admin'::public.app_role`,
            [A.id, ownerId],
          ),
        );
        expect(toPgError(directErr)).toMatchObject({
          code: "42501",
          message: expect.stringContaining("COMPANY_OWNER_PROTECTED"),
        });
      });

      // إزالة سياسة الاختبار قبل منح دور المستأجر والانتقال لفحوص RPC.
      await actAsSuperuser(client);
      await client.query(`drop policy ${TEST_OWNER_ROLE_SELECT_POLICY} on public.user_roles`);

      await grantTenantRole(client, A.id, ownerId);
      await linkOwnerTenant(client, A.id, ownerId, ownerTenantId);

      await runAsUser(client, { id: deleteOnlyStaffId }, async () => {
        const visibleOwner = await client.query(`select 1 from public.profiles where id = $1`, [
          ownerId,
        ]);
        expect(visibleOwner.rowCount).toBe(0);
        const visibleOwnerRoles = await client.query(
          `select 1 from public.user_roles where user_id = $1`,
          [ownerId],
        );
        expect(visibleOwnerRoles.rowCount).toBe(0);

        expect((await callRevokeRpc(client, ownerId, "tenant")).error?.message).toContain(
          "COMPANY_OWNER_PROTECTED",
        );
        expect((await callRevokeRpc(client, ownerId, "admin")).error?.message).toContain(
          "COMPANY_OWNER_PROTECTED",
        );
      });

      expect(await readRoleState(client, A.id, ownerId, "admin")).toEqual({
        hasRole: true,
        portalTenantId: ownerTenantId,
        assignmentCount: 1,
      });
      expect((await readRoleState(client, A.id, ownerId, "tenant")).hasRole).toBe(true);
      expect(await readRevokeAudits(client, A.id, ownerId)).toHaveLength(0);

      const selfRevoke = await revokeAsUser(client, A.users.admin, ownerId, "tenant");
      expect(selfRevoke.error).toBeNull();
      expect(selfRevoke.result).toEqual({
        revoked: true,
        clearedTenantLink: true,
        removedAssignments: 1,
      });
      expect(await readRoleState(client, A.id, ownerId, "tenant")).toEqual({
        hasRole: false,
        portalTenantId: null,
        assignmentCount: 0,
      });
      expect(await readRevokeAudits(client, A.id, ownerId)).toHaveLength(1);
    });
  });
});
