import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { actAsCompanyUser, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import {
  actAs,
  actAsSuperuser,
  captureRaiseError,
  closePool,
  getPool,
  withRollback,
} from "@/db/testDb";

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
interface ConcurrencyFixture {
  companyId: string;
  secondAdminId: string;
  candidateId: string;
  tenantId: string;
  platformAdminId: string;
}

const REVOKE_RPC = `select public.revoke_user_role($1, $2::public.app_role) as result`;
const REVOKE_AUDIT_ACTION = "user.role.revoke";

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

/** ينشئ مستخدم GoTrue وملفه الشخصي وأدواره داخل الشركة لأغراض الاختبار. */
async function insertStaffUser(
  client: PoolClient,
  companyId: string,
  role: "admin" | "accountant" | "collector" | "readonly",
  options: { isOwner?: boolean; extraRoles?: Array<"tenant"> } = {},
): Promise<string> {
  const userId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [userId, `${userId}@auth.ijary.invalid`],
  );
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active, is_company_owner)
     values ($1, $2, $3, $4, true, $5)
     on conflict (id) do update
       set company_id = excluded.company_id, username = excluded.username,
           display_name = excluded.display_name, is_active = true,
           is_company_owner = excluded.is_company_owner`,
    [userId, companyId, `${role}_${userId.slice(0, 8)}`, `Test ${role}`, options.isOwner ?? false],
  );
  for (const r of [role, ...(options.extraRoles ?? [])]) {
    await client.query(
      `insert into public.user_roles (company_id, user_id, role)
       values ($1, $2, $3::public.app_role) on conflict do nothing`,
      [companyId, userId, r],
    );
  }
  return userId;
}

/** ينشئ سجل مستأجر جديداً داخل الشركة ليرتبط بحساب بوابة. */
async function insertTenant(client: PoolClient, companyId: string, label: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name, lifecycle)
     values ($1, $2, $3, 'active'::public.tenant_lifecycle) returning id`,
    [`T-REV-${label}-${tag}`, companyId, `مستأجر ${label} ${tag}`],
  );
  return rows[0].id;
}

/** يمنح دوراً إضافياً لمستخدم داخل الشركة بصلاحية الخادم. */
async function grantRole(
  client: PoolClient,
  companyId: string,
  userId: string,
  role: "tenant" | "accountant",
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.user_roles (company_id, user_id, role)
     values ($1, $2, $3::public.app_role) on conflict do nothing`,
    [companyId, userId, role],
  );
}

/** يربط حساب بوابة بمستأجر أو أكثر داخل الشركة بصلاحية الخادم. */
async function linkTenants(
  client: PoolClient,
  companyId: string,
  userId: string,
  tenantIds: string[],
  setPortalTenantId?: string,
): Promise<void> {
  await actAsSuperuser(client);
  for (const tenantId of tenantIds) {
    await client.query(
      `insert into public.user_tenants (company_id, user_id, tenant_id) values ($1, $2, $3)`,
      [companyId, userId, tenantId],
    );
  }
  if (setPortalTenantId) {
    await client.query(
      `update public.profiles set tenant_id = $1 where id = $2 and company_id = $3`,
      [setPortalTenantId, userId, companyId],
    );
  }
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

/**
 * يشغّل عبارة على اتصال مستقل مع `lock_timeout = '0'` وسقف `statement_timeout = '3s'`
 * لإثبات رفض `NOWAIT` الفوري وليس انتهاء مهلة القفل.
 */
async function runWithNowait(
  client: PoolClient,
  setup: () => Promise<void>,
  op: () => Promise<unknown>,
): Promise<PgErrorShape | null> {
  await client.query("begin");
  try {
    await client.query("set local lock_timeout = '0'; set local statement_timeout = '3s'");
    await setup();
    await op();
    await client.query("commit");
    return null;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    return toPgError(error);
  }
}

/** يهيّئ بيانات التزامن الملتزمة بحجز الاتصالين بالتسلسل وتنظيف البيانات والاتصالات في `finally`. */
async function withCommittedFixture(
  fn: (fx: ConcurrencyFixture, c1: PoolClient, c2: PoolClient) => Promise<void>,
): Promise<void> {
  const pool = getPool();
  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  let c1: PoolClient | null = null;
  let c2: PoolClient | null = null;
  let fx: ConcurrencyFixture | null = null;
  let primaryErr: unknown = null;
  let cleanupErr: unknown = null;
  const userIds: string[] = [];

  try {
    c1 = await pool.connect();
    c2 = await pool.connect();
    await c1.query("begin");
    await actAsSuperuser(c1);
    const { rows } = await c1.query<{ id: string }>(
      `insert into public.companies (name_ar, name_en, slug, status)
       values ($1, $2, $3, 'active') returning id`,
      [`شركة سحب ذري ${tag}`, `Atomic Revoke Co ${tag}`, `co-rev-${tag}`],
    );
    const companyId = rows[0].id;
    await c1.query(
      `insert into public.company_domains (company_id, host, kind, is_primary, verification_status)
       values ($1, $2, 'subdomain', true, 'verified')`,
      [companyId, `co-rev-${tag}.ijary.app`],
    );
    const ownerId = await insertStaffUser(c1, companyId, "admin", { isOwner: true });
    const secondAdminId = await insertStaffUser(c1, companyId, "admin");
    const candidateId = await insertStaffUser(c1, companyId, "admin", { extraRoles: ["tenant"] });
    const tenantId = await insertTenant(c1, companyId, "conc");
    const platformAdminId = await seedPlatformAdmin(c1);
    userIds.push(ownerId, secondAdminId, candidateId, platformAdminId);
    await linkTenants(c1, companyId, candidateId, [tenantId], tenantId);
    await c1.query("commit");
    fx = { companyId, secondAdminId, candidateId, tenantId, platformAdminId };
    await fn(fx, c1, c2);
  } catch (error) {
    primaryErr = error;
  } finally {
    if (c1) await c1.query("rollback").catch(() => {});
    if (c2) await c2.query("rollback").catch(() => {});
    if (c1 && fx) {
      try {
        await c1.query("begin");
        await actAsSuperuser(c1);
        await c1.query(`select set_config('ijary.deleting_company', $1, true)`, [fx.companyId]);
        await c1.query(`set local session_replication_role = replica`);
        await c1.query(`delete from public.audit_logs where company_id = $1`, [fx.companyId]);
        await c1.query(`delete from public.platform_audit_log where company_id = $1`, [
          fx.companyId,
        ]);
        await c1.query(`set local session_replication_role = origin`);
        for (const table of [
          "user_tenants",
          "user_roles",
          "profiles",
          "tenants",
          "company_domains",
        ]) {
          await c1.query(`delete from public.${table} where company_id = $1`, [fx.companyId]);
        }
        await c1.query(`delete from public.platform_admins where user_id = $1`, [
          fx.platformAdminId,
        ]);
        await c1.query(`delete from auth.users where id = any($1::uuid[])`, [userIds]);
        await c1.query(`delete from public.companies where id = $1`, [fx.companyId]);
        await c1.query("commit");
      } catch (error) {
        cleanupErr = error;
        await c1.query("rollback").catch(() => {});
      }
    }
    if (c1) c1.release();
    if (c2) c2.release();
  }
  if (primaryErr !== null && cleanupErr !== null) {
    throw new AggregateError([primaryErr, cleanupErr], "Test and fixture cleanup both failed");
  }
  if (primaryErr !== null) throw primaryErr;
  if (cleanupErr !== null) throw cleanupErr;
}

describe("public.revoke_user_role atomic contract (#32)", () => {
  test("revokes tenant role, clears portal link and exact assignment count, and writes one audit row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const extraTenantId = await insertTenant(client, A.id, "extra");
      await linkTenants(client, A.id, renter.id, [renter.tenantId!, extraTenantId]);

      const outcome = await revokeAsUser(client, A.users.admin, renter.id, "tenant");
      expect(outcome.error).toBeNull();
      expect(outcome.result).toEqual({
        revoked: true,
        clearedTenantLink: true,
        removedAssignments: 2,
      });
      expect(await readRoleState(client, A.id, renter.id, "tenant")).toEqual({
        hasRole: false,
        portalTenantId: null,
        assignmentCount: 0,
      });
      expect(await readRevokeAudits(client, A.id, renter.id)).toEqual([
        {
          actor_id: A.users.admin.id,
          entity_type: "user",
          entity_id: renter.id,
          before: { role: "tenant" },
          after: { cleared_tenant_link: true, removed_assignments: 2 },
          result: "success",
        },
      ]);
    });
  });

  test("reports clearedTenantLink: false when tenant_id was already null", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      await actAsSuperuser(client);
      await client.query(`update public.profiles set tenant_id = null where id = $1`, [renter.id]);

      const outcome = await revokeAsUser(client, A.users.admin, renter.id, "tenant");
      expect(outcome.error).toBeNull();
      expect(outcome.result).toEqual({
        revoked: true,
        clearedTenantLink: false,
        removedAssignments: 0,
      });
      expect(await readRevokeAudits(client, A.id, renter.id)).toHaveLength(1);
    });
  });

  test("keeps tenant links intact when revoking a managerial role from a dual-role user", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await grantRole(client, A.id, renter.id, "accountant");
      await linkTenants(client, A.id, renter.id, [tenantId]);

      const outcome = await revokeAsUser(client, A.users.admin, renter.id, "accountant");
      expect(outcome.error).toBeNull();
      expect(outcome.result).toEqual({
        revoked: true,
        clearedTenantLink: false,
        removedAssignments: 0,
      });
      expect(await readRoleState(client, A.id, renter.id, "accountant")).toEqual({
        hasRole: false,
        portalTenantId: tenantId,
        assignmentCount: 1,
      });
      expect((await readRoleState(client, A.id, renter.id, "tenant")).hasRole).toBe(true);
      expect(await readRevokeAudits(client, A.id, renter.id)).toHaveLength(1);
    });
  });

  test("rejects missing role without touching tenant links or writing audit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await linkTenants(client, A.id, renter.id, [tenantId]);

      const outcome = await revokeAsUser(client, A.users.admin, renter.id, "accountant");
      expect(outcome.result).toBeNull();
      expect(outcome.error?.message).toMatch(/not found/i);
      expect(await readRoleState(client, A.id, renter.id, "tenant")).toEqual({
        hasRole: true,
        portalTenantId: tenantId,
        assignmentCount: 1,
      });
      expect(await readRevokeAudits(client, A.id, renter.id)).toHaveLength(0);
    });
  });

  test("rolls back role deletion and tenant link cleanup when audit insert fails", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const renter = A.users.tenant;
      const tenantId = renter.tenantId!;
      await linkTenants(client, A.id, renter.id, [tenantId]);
      await client.query(`
        create or replace function public.__test_fail_revoke_audit()
        returns trigger language plpgsql as $$
        begin
          if new.action = 'user.role.revoke' then raise exception 'AUDIT_FORCED_FAILURE'; end if;
          return new;
        end; $$;
        create trigger zz_test_fail_revoke_audit
          before insert on public.audit_logs
          for each row execute function public.__test_fail_revoke_audit();
      `);

      const outcome = await revokeAsUser(client, A.users.admin, renter.id, "tenant");
      expect(outcome.result).toBeNull();
      expect(outcome.error?.message).toContain("AUDIT_FORCED_FAILURE");
      expect(await readRoleState(client, A.id, renter.id, "tenant")).toEqual({
        hasRole: true,
        portalTenantId: tenantId,
        assignmentCount: 1,
      });
      expect(await readRevokeAudits(client, A.id, renter.id)).toHaveLength(0);
    });
  });

  test("enforces company isolation and rejects unauthorized callers", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const renterA = A.users.tenant;
      const tenantIdA = renterA.tenantId!;
      await linkTenants(client, A.id, renterA.id, [tenantIdA]);

      const crossCompany = await revokeAsUser(client, B.users.admin, renterA.id, "tenant");
      expect(crossCompany.result).toBeNull();
      expect(crossCompany.error).not.toBeNull();

      const unauthorized = await revokeAsUser(client, A.users.readonly, renterA.id, "tenant");
      expect(unauthorized.result).toBeNull();
      expect(unauthorized.error).not.toBeNull();

      expect(await readRoleState(client, A.id, renterA.id, "tenant")).toEqual({
        hasRole: true,
        portalTenantId: tenantIdA,
        assignmentCount: 1,
      });
      expect(await readRevokeAudits(client, A.id, renterA.id)).toHaveLength(0);
      expect(await readRevokeAudits(client, B.id, renterA.id)).toHaveLength(0);
    });
  });

  test("protects owner admin and tenant roles even without users.read, while owner can revoke own tenant role", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const ownerId = A.users.admin.id;
      const tenantId = A.users.tenant.tenantId!;
      await markAsOwner(client, A.id, ownerId);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");
      await runAsUser(client, { id: secondAdminId }, async () => {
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
      await grantRole(client, A.id, ownerId, "tenant");
      const deleteOnlyStaffId = await insertStaffUser(client, A.id, "collector");
      await linkTenants(client, A.id, ownerId, [tenantId], tenantId);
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

        expect((await callRevokeRpc(client, ownerId, "tenant")).error?.message).toContain(
          "COMPANY_OWNER_PROTECTED",
        );
        expect((await callRevokeRpc(client, ownerId, "admin")).error?.message).toContain(
          "COMPANY_OWNER_PROTECTED",
        );
      });
      expect(await readRoleState(client, A.id, ownerId, "admin")).toEqual({
        hasRole: true,
        portalTenantId: tenantId,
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

  test("fails fast with 55P03 during ownership transfer, then COMPANY_OWNER_PROTECTED after commit", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAs(c1, "service_role");
      await c1.query(`select public.platform_set_company_owner($1, $2, $3, false)`, [
        fx.companyId,
        fx.candidateId,
        fx.platformAdminId,
      ]);

      const setup = () => actAsCompanyUser(c2, fx.secondAdminId);
      const revokeCandidateTenant = () => c2.query(REVOKE_RPC, [fx.candidateId, "tenant"]);

      const duringTransfer = await runWithNowait(c2, setup, revokeCandidateTenant);
      expect(duringTransfer?.code).toBe("55P03");
      expect(duringTransfer?.message).toMatch(/could not obtain lock/i);
      expect(duringTransfer?.message).not.toMatch(/lock timeout/i);
      await c1.query("commit");
      expect((await runWithNowait(c2, setup, revokeCandidateTenant))?.message).toContain(
        "COMPANY_OWNER_PROTECTED",
      );
      expect(await readRoleState(c1, fx.companyId, fx.candidateId, "tenant")).toEqual({
        hasRole: true,
        portalTenantId: fx.tenantId,
        assignmentCount: 1,
      });
      expect(await readRevokeAudits(c1, fx.companyId, fx.candidateId)).toHaveLength(0);
    });
  });
});
