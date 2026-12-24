import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import {
  actAsCompanyService,
  actAsCompanyUser,
  runAsCompanyService,
  runAsUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";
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

interface PgErrorShape {
  code?: string;
  message: string;
}
interface ConcurrencyFixture {
  companyId: string;
  secondAdminId: string;
  candidateId: string;
  tenantId: string;
  extraTenantId: string;
  platformAdminId: string;
}

const GUARD_FNS = [
  "public.tg_user_tenants_protect_company_owner()",
  "public.tg_user_roles_protect_owner_tenant_role()",
] as const;

const APP_ROLES = ["anon", "authenticated", "company_service", "service_role"] as const;
const DEL_ROLE = `delete from public.user_roles where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;
const INS_LINK = `insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`;
const DEL_LINK = `delete from public.user_tenants where user_id = $1 and tenant_id = $2`;
const INS_ROLE = `insert into public.user_roles (company_id, user_id, role) values ($1, $2, 'tenant'::public.app_role)`;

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
 * يتحقق من فشل العبارة بالرسالة المطلوبة (ورمز SQLSTATE عند تمريره) دون تسريب `COMPANY_OWNER_PROTECTED`.
 */
async function expectDenied(
  client: PoolClient,
  run: () => Promise<unknown>,
  pattern: string | RegExp,
  opts?: { code?: string; forbidOwnerLeak?: boolean; allowZeroRows?: boolean },
): Promise<void> {
  let rowCount: number | null = null;
  const err = await captureRaiseError(client, async () => {
    const res = await run();
    rowCount = (res as { rowCount?: number | null } | null)?.rowCount ?? null;
  });
  if (err === null && opts?.allowZeroRows) return expect(rowCount).toBe(0);
  expect(err).not.toBeNull();
  const pgErr = toPgError(err);
  if (opts?.code) expect(pgErr.code).toBe(opts.code);
  if (typeof pattern === "string") expect(pgErr.message).toContain(pattern);
  else expect(pgErr.message).toMatch(pattern);
  if (opts?.forbidOwnerLeak) expect(pgErr.message).not.toContain("COMPANY_OWNER_PROTECTED");
}

/**
 * يعيد عدد صفوف دور المستأجر وربط `user_tenants` للتحقق من عدم تغيّر الحالة بعد الرفض.
 */
async function countTenantLinks(
  client: PoolClient,
  companyId: string,
  userId: string,
  tenantId: string,
): Promise<{ roles: number; links: number }> {
  await actAsSuperuser(client);
  const r = await client.query(DEL_ROLE.replace("delete", "select 1"), [companyId, userId]);
  const l = await client.query(DEL_LINK.replace("delete", "select 1"), [userId, tenantId]);
  return { roles: r.rowCount ?? 0, links: l.rowCount ?? 0 };
}

/**
 * ينشئ مستخدم GoTrue وملفه الشخصي وأدواره داخل الشركة لأغراض الاختبار.
 */
async function insertStaffUser(
  client: PoolClient,
  companyId: string,
  role: "admin" | "accountant" | "collector" | "readonly",
  opts: { isOwner?: boolean; extraRoles?: Array<"tenant"> } = {},
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [id, `${id}@users.local`],
  );
  await client.query(
    `insert into public.profiles (id, company_id, username, display_name, is_active, is_company_owner)
     values ($1, $2, $3, $4, true, $5)
     on conflict (id) do update
       set company_id = excluded.company_id, username = excluded.username,
           display_name = excluded.display_name, is_active = true,
           is_company_owner = excluded.is_company_owner`,
    [id, companyId, `${role}_${id.slice(0, 8)}`, `Test ${role}`, opts.isOwner ?? false],
  );
  for (const r of [role, ...(opts.extraRoles ?? [])]) {
    await client.query(
      `insert into public.user_roles (company_id, user_id, role) values ($1, $2, $3::public.app_role)`,
      [companyId, id, r],
    );
  }
  return id;
}

/**
 * ينشئ صف مستأجر جديد غير مرتبط بأي حساب بوابة داخل الشركة.
 */
async function insertTenant(client: PoolClient, companyId: string, label: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name, lifecycle)
     values ($1, $2, $3, 'active'::public.tenant_lifecycle) returning id`,
    [`T-${label}-${tag}`, companyId, `مستأجر ${label} ${tag}`],
  );
  return rows[0].id;
}

/**
 * ينفّذ عبارة تعديل داخل معاملة مستقلة مع مهلة قصيرة لالتقاط رمز SQLSTATE دون تعليق الاتصال.
 */
async function runWithTimeout(
  client: PoolClient,
  setup: () => Promise<void>,
  run: () => Promise<unknown>,
): Promise<PgErrorShape | null> {
  await client.query("begin");
  try {
    await client.query(`set local statement_timeout = '3000ms'`);
    await setup();
    await run();
    await client.query("rollback");
    return null;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    return toPgError(err);
  }
}

/**
 * يهيّئ بيانات تزامن ملتزمة على اتصالين منفصلين ثم يحذفها بالكامل مع `platform_audit_log` في `finally`.
 */
async function withCommittedFixture(
  fn: (fx: ConcurrencyFixture, c1: PoolClient, c2: PoolClient) => Promise<void>,
): Promise<void> {
  const pool = getPool();
  const [c1, c2] = await Promise.all([pool.connect(), pool.connect()]);
  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  let fx: ConcurrencyFixture | null = null;
  let primaryErr: unknown = null;
  let cleanupErr: unknown = null;
  const userIds: string[] = [];
  try {
    await c1.query("begin");
    await actAsSuperuser(c1);
    const { rows } = await c1.query<{ id: string }>(
      `insert into public.companies (name_ar, name_en, slug, status) values ($1, $2, $3, 'active') returning id`,
      [`شركة تزامن ${tag}`, `Concurrency Co ${tag}`, `co-conc-${tag}`],
    );
    const companyId = rows[0].id;
    await c1.query(
      `insert into public.company_domains (company_id, host, kind, is_primary, verification_status)
       values ($1, $2, 'subdomain', true, 'verified')`,
      [companyId, `co-conc-${tag}.ijary.app`],
    );
    const ownerId = await insertStaffUser(c1, companyId, "admin", { isOwner: true });
    const secondAdminId = await insertStaffUser(c1, companyId, "admin");
    const candidateId = await insertStaffUser(c1, companyId, "admin", { extraRoles: ["tenant"] });
    const tenantId = await insertTenant(c1, companyId, "seed");
    const extraTenantId = await insertTenant(c1, companyId, "extra");
    const platformAdminId = await seedPlatformAdmin(c1);
    userIds.push(ownerId, secondAdminId, candidateId, platformAdminId);
    await c1.query(INS_LINK, [candidateId, tenantId]);
    await c1.query("commit");
    fx = { companyId, secondAdminId, candidateId, tenantId, extraTenantId, platformAdminId };
    await fn(fx, c1, c2);
  } catch (err) {
    primaryErr = err;
  } finally {
    await c1.query("rollback").catch(() => {});
    await c2.query("rollback").catch(() => {});
    if (fx) {
      try {
        await c1.query("begin");
        await actAsSuperuser(c1);
        await c1.query(`select set_config('ijary.deleting_company', $1, true)`, [fx.companyId]);
        await c1.query(`set local session_replication_role = replica`);
        await c1.query(`delete from public.platform_audit_log where company_id = $1`, [
          fx.companyId,
        ]);
        await c1.query(`set local session_replication_role = origin`);
        for (const t of ["user_tenants", "user_roles", "profiles", "tenants", "company_domains"]) {
          await c1.query(`delete from public.${t} where company_id = $1`, [fx.companyId]);
        }
        await c1.query(`delete from public.platform_admins where user_id = $1`, [
          fx.platformAdminId,
        ]);
        await c1.query(`delete from auth.users where id = any($1::uuid[])`, [userIds]);
        await c1.query(`delete from public.companies where id = $1`, [fx.companyId]);
        const { rows } = await c1.query<{ n: number }>(
          `select count(*)::int as n from public.platform_audit_log where company_id = $1`,
          [fx.companyId],
        );
        expect(rows[0].n).toBe(0);
        await c1.query("commit");
      } catch (err) {
        cleanupErr = err;
        await c1.query("rollback").catch(() => {});
      }
    }
    c1.release();
    c2.release();
  }
  if (primaryErr !== null && cleanupErr !== null) {
    throw new AggregateError([primaryErr, cleanupErr], "Test and fixture cleanup both failed");
  }
  if (primaryErr !== null) throw primaryErr;
  if (cleanupErr !== null) throw cleanupErr;
}

describe("358_company_owner_guard_hardening: RPC exposure and trigger security (PR #20 Thread #2)", () => {
  test("public.is_company_owner_in_current_company does not exist in public schema", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'is_company_owner_in_current_company'`,
      );
      expect(rows).toHaveLength(0);
    });
  });

  test.each(GUARD_FNS)(
    "%s is security definer owned by postgres with EXECUTE revoked from app roles",
    async (fnSig) => {
      await withRollback(async (client) => {
        const { rows: meta } = await client.query(
          `select p.prosecdef, pg_get_userbyid(p.proowner) as owner from pg_proc p where p.oid = $1::regprocedure`,
          [fnSig],
        );
        expect(meta).toEqual([{ prosecdef: true, owner: "postgres" }]);
        for (const role of APP_ROLES) {
          const { rows: priv } = await client.query<{ ok: boolean }>(
            `select has_function_privilege($1, $2::regprocedure, 'EXECUTE') as ok`,
            [role, fnSig],
          );
          expect(priv[0].ok, `${role} should not execute ${fnSig}`).toBe(false);
        }
      });
    },
  );
});

describe("358_company_owner_guard_hardening: no BEFORE INSERT owner-oracle leak (Astra catch #1)", () => {
  test("staff without users.assign_tenants or users.update gets RLS denial, not COMPANY_OWNER_PROTECTED", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      const readonlyId = A.users.readonly.id;
      const tenantId = A.users.tenant.tenantId!;

      await runAsUser(client, { id: readonlyId }, async () => {
        const sql = `select public.has_permission($1, 'users.assign_tenants') as can_assign, public.has_permission($1, 'users.update') as can_update`;
        expect((await client.query(sql, [readonlyId])).rows[0]).toEqual({
          can_assign: false,
          can_update: false,
        });
        const ins = () => client.query(INS_LINK, [A.users.admin.id, tenantId]);
        const rol = () => client.query(INS_ROLE, [A.id, A.users.admin.id]);
        for (const op of [ins, rol]) {
          await expectDenied(client, op, /row-level security/i, { forbidOwnerLeak: true });
        }
      });
    });
  });
});

describe("358_company_owner_guard_hardening: fail-closed company context (Astra catch #1)", () => {
  test("deactivated authenticated admin fails closed on user_roles delete and user_tenants insert", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const deactivatedId = await insertStaffUser(client, A.id, "admin");
      const tenantId = A.users.tenant.tenantId!;

      await actAsSuperuser(client);
      await client.query(INS_ROLE, [A.id, A.users.accountant.id]);
      await client.query(`update public.profiles set is_active = false where id = $1`, [
        deactivatedId,
      ]);

      await runAsUser(client, { id: deactivatedId }, async () => {
        await expectDenied(
          client,
          () => client.query(DEL_ROLE, [A.id, A.users.accountant.id]),
          /COMPANY_REQUIRED|row-level security/i,
          { allowZeroRows: true },
        );
        await expectDenied(
          client,
          () => client.query(INS_LINK, [A.users.accountant.id, tenantId]),
          /COMPANY_REQUIRED|row-level security/i,
        );
      });
      expect(await countTenantLinks(client, A.id, A.users.accountant.id, tenantId)).toEqual({
        roles: 1,
        links: 0,
      });
    });
  });

  test.each([
    { label: "missing company_id claim", useCompanyB: false },
    { label: "company B claim targeting company A row", useCompanyB: true },
  ])("company_service with $label fails closed with COMPANY_REQUIRED (42501)", async (v) => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      await client.query(INS_ROLE, [A.id, A.users.admin.id]);
      const tenantId = A.users.tenant.tenantId!;

      await runAsCompanyService(client, v.useCompanyB ? B.id : null, async () => {
        const cases: Array<[() => Promise<unknown>, boolean?]> = [
          [() => client.query(DEL_ROLE, [A.id, A.users.admin.id]), true],
          [() => client.query(INS_ROLE, [A.id, A.users.admin.id])],
          [() => client.query(INS_LINK, [A.users.admin.id, tenantId])],
        ];
        for (const [op, allowZeroRows] of cases) {
          await expectDenied(client, op, "COMPANY_REQUIRED", { code: "42501", allowZeroRows });
        }
      });
      expect(await countTenantLinks(client, A.id, A.users.admin.id, tenantId)).toEqual({
        roles: 1,
        links: 0,
      });
    });
  });
});

describe("358_company_owner_guard_hardening: UPDATE user_roles tenant user_id", () => {
  test("authenticated admin cannot reassign tenant role onto or off owner via UPDATE, while non-owner move succeeds", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const secondAdminId = await insertStaffUser(client, A.id, "admin");
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      await client.query(
        `insert into public.user_roles (company_id, user_id, role)
         values ($1, $2, 'tenant'::public.app_role), ($1, $3, 'tenant'::public.app_role)`,
        [A.id, A.users.admin.id, A.users.accountant.id],
      );
      // `user_roles` has no FOR UPDATE policy (and may lack UPDATE grant on PG 15 CI)
      // for `authenticated`; grant both inside withRollback to exercise the trigger itself.
      await client.query(`grant update on public.user_roles to authenticated`);
      await client.query(
        `create policy __test_user_roles_update_authenticated on public.user_roles
           for update to authenticated
           using (company_id = (select public.current_company_id()))
           with check (company_id = (select public.current_company_id()))`,
      );
      const moveSql = `update public.user_roles set user_id = $1 where company_id = $2 and user_id = $3 and role = 'tenant'::public.app_role`;
      await runAsUser(client, { id: secondAdminId }, async () => {
        await expectDenied(
          client,
          () => client.query(moveSql, [A.users.admin.id, A.id, A.users.accountant.id]),
          "COMPANY_OWNER_PROTECTED",
          { code: "42501" },
        );
        await expectDenied(
          client,
          () => client.query(moveSql, [A.users.collector.id, A.id, A.users.admin.id]),
          "COMPANY_OWNER_PROTECTED",
          { code: "42501" },
        );
        const res = await client.query(moveSql, [
          A.users.collector.id,
          A.id,
          A.users.accountant.id,
        ]);
        expect(res.rowCount).toBe(1);
      });
      await actAsSuperuser(client);
      const { rows } = await client.query<{ user_id: string }>(
        `select user_id from public.user_roles
          where company_id = $1 and role = 'tenant'::public.app_role and user_id in ($2, $3, $4)`,
        [A.id, A.users.admin.id, A.users.accountant.id, A.users.collector.id],
      );
      expect(rows.map((r) => r.user_id).sort()).toEqual(
        [A.users.admin.id, A.users.collector.id].sort(),
      );
    });
  });
});

describe("358_company_owner_guard_hardening: PG 17 two-connection concurrency (PR #20 Thread #6)", () => {
  test("5a: ownership transfer in flight makes user_roles tenant DELETE fail fast with 55P03, then 42501 after commit", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAs(c1, "service_role");
      await c1.query(`select public.platform_set_company_owner($1, $2, $3, false)`, [
        fx.companyId,
        fx.candidateId,
        fx.platformAdminId,
      ]);
      const setup = () => actAsCompanyUser(c2, fx.secondAdminId);
      const del = () => c2.query(DEL_ROLE, [fx.companyId, fx.candidateId]);
      expect((await runWithTimeout(c2, setup, del))?.code).toBe("55P03");
      await c1.query("commit");
      const after = await runWithTimeout(c2, setup, del);
      expect(after?.code).toBe("42501");
      expect(after?.message).toContain("COMPANY_OWNER_PROTECTED");

      await actAsSuperuser(c1);
      const owner = await c1.query(`select is_company_owner from public.profiles where id = $1`, [
        fx.candidateId,
      ]);
      expect(owner.rows).toEqual([{ is_company_owner: true }]);
      expect((await countTenantLinks(c1, fx.companyId, fx.candidateId, fx.tenantId)).roles).toBe(1);
    });
  });

  test("5b: ownership transfer in flight makes user_tenants INSERT and DELETE fail fast with 55P03, then 42501 after commit", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAs(c1, "service_role");
      await c1.query(`select public.platform_set_company_owner($1, $2, $3, false)`, [
        fx.companyId,
        fx.candidateId,
        fx.platformAdminId,
      ]);
      const setup = () => actAsCompanyUser(c2, fx.secondAdminId);
      const ins = () => c2.query(INS_LINK, [fx.candidateId, fx.extraTenantId]);
      const del = () => c2.query(DEL_LINK, [fx.candidateId, fx.tenantId]);
      expect((await runWithTimeout(c2, setup, ins))?.code).toBe("55P03");
      expect((await runWithTimeout(c2, setup, del))?.code).toBe("55P03");
      await c1.query("commit");
      const insAfter = await runWithTimeout(c2, setup, ins);
      const delAfter = await runWithTimeout(c2, setup, del);
      expect(insAfter?.code).toBe("42501");
      expect(insAfter?.message).toContain("COMPANY_OWNER_PROTECTED");
      expect(delAfter?.code).toBe("42501");
      expect(delAfter?.message).toContain("COMPANY_OWNER_PROTECTED");
    });
  });

  // Full `platform_delete_company_user` interleaving is covered by test `5d` in `companyOwnerGuardHardeningOracles.sqltest.ts`.
  test("5c: mid-window profiles FOR UPDATE lock before auth.users cascade makes concurrent user_roles tenant DELETE fail fast with 55P03 (no 40P01 deadlock)", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAsSuperuser(c1);
      await c1.query(`select 1 from public.profiles where id = $1 for update`, [fx.candidateId]);
      const del = () => c2.query(DEL_ROLE, [fx.companyId, fx.candidateId]);
      const authErr = await runWithTimeout(c2, () => actAsCompanyUser(c2, fx.secondAdminId), del);
      const svcErr = await runWithTimeout(c2, () => actAsCompanyService(c2, fx.companyId), del);
      expect(authErr?.code).toBe("55P03");
      expect(svcErr?.code).toBe("55P03");
      await c1.query(`select set_config('ijary.deleting_user', $1, true)`, [fx.candidateId]);
      await c1.query(`delete from auth.users where id = $1`, [fx.candidateId]);
      await c1.query("commit");
      await actAsSuperuser(c1);
      const left = await c1.query(`select 1 from auth.users where id = $1`, [fx.candidateId]);
      expect(left.rowCount).toBe(0);
    });
  });
});
