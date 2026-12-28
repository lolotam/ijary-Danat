import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";
import {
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

type PgErr = { code?: string; message: string };
type Fx = {
  companyId: string;
  secondAdminId: string;
  candidateId: string;
  tenantId: string;
  platformAdminId: string;
};

const APP_ROLES = ["anon", "authenticated", "company_service", "service_role"] as const;
const TRIGGER_FN = "public.tg_user_roles_cleanup_tenant_links()";
const DEL_TENANT = `delete from public.user_roles where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;
const INS_LINK = `insert into public.user_tenants (company_id, user_id, tenant_id) values ($1, $2, $3)`;
const INS_ROLE = `insert into public.user_roles (company_id, user_id, role) values ($1, $2, $3::public.app_role)`;
const CLEARED = { portalTenantId: null, linkCount: 0 };
const ZERO = { audit: 0, co: 0, users: 0 };
const UPD_ROLE = `update public.user_roles set`;
const WHERE_TENANT = `where company_id = $2 and user_id = $3 and role = 'tenant'::public.app_role`;
const DEL_AUDIT_SQL = `delete from public.platform_audit_log where company_id = $1`;
const CNT_LEFT_SQL = `select (select count(*)::int from public.platform_audit_log where company_id = $1) as audit, (select count(*)::int from public.companies where id = $1) as co, (select count(*)::int from auth.users where id = any($2::uuid[])) as users`;
const DEL_USER_RPC = `select public.platform_delete_company_user($1, $2, $3)`;
const SET_OWNER_RPC = `select public.platform_set_company_owner($1, $2, $3, false)`;

/** يستخرج رمز SQLSTATE ونص الرسالة من استثناء PostgreSQL. */
const toPgError = (e: unknown): PgErr =>
  e instanceof Error
    ? { code: (e as Error & { code?: string }).code, message: e.message }
    : { message: String(e) };

/** يضبط قيمة متغير جلسة محلي داخل المعاملة الحالية. */
const setGuc = (c: PoolClient, k: string, v: string) =>
  c.query(`select set_config($1, $2, true)`, [k, v]);

/** يحذف صف دور المستأجر لمستخدم داخل شركة ويعيد عدد الصفوف المحذوفة. */
const delTenant = async (c: PoolClient, cid: string, uid: string) =>
  (await c.query(DEL_TENANT, [cid, uid])).rowCount;

/** يرجع المعاملة للوراء ويلتقط أي خطأ بدل تجاهله بصمت. */
async function safeRollback(c: PoolClient): Promise<unknown> {
  try {
    await c.query("rollback");
    return null;
  } catch (err) {
    return err;
  }
}

/** يقرأ رابط البوابة وعدد صفوف `user_tenants` لمستخدم داخل شركة. */
async function readLinks(c: PoolClient, cid: string, uid: string) {
  await actAsSuperuser(c);
  const sql = `select (select tenant_id from public.profiles where id = $1 and company_id = $2) as t, (select count(*)::int from public.user_tenants where user_id = $1 and company_id = $2) as n`;
  const { rows } = await c.query<{ t: string | null; n: number }>(sql, [uid, cid]);
  return { portalTenantId: rows[0]?.t ?? null, linkCount: rows[0]?.n ?? 0 };
}

/** ينتظر حتى يثبت `pg_blocking_pids` أن `blockerPid` يحجب `blockedPid` فعلياً. */
async function waitUntilBlockedBy(obs: PoolClient, blockedPid: number, blockerPid: number) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const r = await obs.query<{ pids: number[] }>(`select pg_blocking_pids($1) as pids`, [
      blockedPid,
    ]);
    if (r.rows[0]?.pids.includes(blockerPid)) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`Expected pid ${blockerPid} to block pid ${blockedPid} within 2000ms`);
}

/** ينشئ سجل مستأجر جديد داخل الشركة لاختبارات الربط والتنظيف. */
async function insertTenant(c: PoolClient, cid: string, label: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  await actAsSuperuser(c);
  const sql = `insert into public.tenants (code, company_id, name, lifecycle) values ($1, $2, $3, 'active'::public.tenant_lifecycle) returning id`;
  return (await c.query<{ id: string }>(sql, [`T-${label}-${tag}`, cid, `مستأجر ${tag}`])).rows[0]
    .id;
}

/** ينشئ موظفاً في `auth.users` و`profiles` و`user_roles` ضمن شركة محددة. */
async function insertStaff(
  c: PoolClient,
  cid: string,
  role: "admin" | "accountant",
  extra: Array<"tenant"> = [],
): Promise<string> {
  const id = randomUUID();
  const authSql = `insert into auth.users (id, instance_id, aud, role, email) values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`;
  const profSql = `insert into public.profiles (id, company_id, username, display_name, is_active, is_company_owner) values ($1, $2, $3, $4, true, false) on conflict (id) do update set company_id = excluded.company_id, is_active = true, is_company_owner = false`;
  await c.query(authSql, [id, `${id}@users.local`]);
  await c.query(profSql, [id, cid, `${role}_${id.slice(0, 8)}`, `Test ${role}`]);
  for (const r of [role, ...extra]) await c.query(INS_ROLE, [cid, id, r]);
  return id;
}

/** ينفّذ محاولة تجاوز علامة حماية (`deleting_company` أو `deleting_user`) ضمن الدور المطلوب. */
async function attemptGucBypass(
  c: PoolClient,
  mode: "admin" | "service" | "nonApi" | "conflict",
  guc: "ijary.deleting_company" | "ijary.deleting_user",
  gucVal: string,
  cid: string,
  adminId: string,
  renterId: string,
) {
  if (mode === "admin" || mode === "service") {
    const exec = async () => {
      await setGuc(c, guc, gucVal);
      expect(await delTenant(c, cid, renterId)).toBe(1);
    };
    return mode === "admin"
      ? runAsUser(c, { id: adminId }, exec)
      : runAsCompanyService(c, cid, exec);
  }
  if (mode === "nonApi") {
    await c.query(
      `create role __test_non_api_359 nologin; do $$ begin execute format('grant __test_non_api_359 to %I', current_user); end $$; grant usage on schema public to __test_non_api_359; grant select, delete on public.user_roles to __test_non_api_359; create policy __t_del on public.user_roles for delete to __test_non_api_359 using (true); create policy __t_sel on public.user_roles for select to __test_non_api_359 using (true);`,
    );
    await setGuc(c, "request.jwt.claims", "");
    await setGuc(c, guc, gucVal);
    await c.query(`set local role __test_non_api_359`);
  } else {
    await setGuc(c, "request.jwt.claims", '{"role":"authenticated"}');
    await setGuc(c, guc, gucVal);
  }
  expect(await delTenant(c, cid, renterId)).toBe(1);
}

/** ينفّذ عبارة لاختبار `NOWAIT` مع تعطيل `lock_timeout` وسقف `statement_timeout = '3s'`. */
async function runNoWaitProbe(
  c: PoolClient,
  setup: () => Promise<void>,
  run: () => Promise<unknown>,
) {
  await c.query("begin; set local lock_timeout = '0'; set local statement_timeout = '3s';");
  let err: PgErr | null = null;
  try {
    await setup();
    await run();
  } catch (e) {
    err = toPgError(e);
  }
  const rbErr = await safeRollback(c);
  if (rbErr !== null)
    throw new AggregateError(err ? [err, rbErr] : [rbErr], "NOWAIT rollback failed");
  return err;
}

/** يميّز أخطاء انقطاع الاتصال التي تسوّغ إعادة محاولة التنظيف على اتصال بديل عن أخطاء SQL والمنطق. */
function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (e?.code && (e.code.startsWith("08") || ["57P01", "57P02", "57P03"].includes(e.code))) {
    return true;
  }
  const msg = typeof e?.message === "string" ? e.message : "";
  return /connection terminated|client has already been released|ECONNRESET|EPIPE|ETIMEDOUT/i.test(
    msg,
  );
}

/** ينفّذ حذف بيانات الاختبار الملتزمة مع `platform_audit_log` ويتحقق من عدم بقاء أي صفوف. */
async function runFixtureCleanup(cl: PoolClient, fx: Fx, userIds: string[]): Promise<void> {
  const cid = fx.companyId;
  await cl.query("begin");
  await actAsSuperuser(cl);
  await setGuc(cl, "ijary.deleting_company", cid);
  await cl.query(`set local session_replication_role = replica`);
  await cl.query(DEL_AUDIT_SQL, [cid]);
  await cl.query(`set local session_replication_role = origin`);
  for (const t of ["user_tenants", "user_roles", "profiles", "tenants", "company_domains"]) {
    await cl.query(`delete from public.${t} where company_id = $1`, [cid]);
  }
  await cl.query(`delete from public.platform_admins where user_id = $1`, [fx.platformAdminId]);
  await cl.query(`delete from auth.users where id = any($1::uuid[])`, [userIds]);
  await cl.query(`delete from public.companies where id = $1`, [cid]);
  expect((await cl.query(CNT_LEFT_SQL, [cid, userIds])).rows[0]).toEqual(ZERO);
  await cl.query("commit");
}

/** يهيّئ بيانات تزامن ملتزمة على اتصالين ويحرّر الأول عند فشل الثاني ويستبعد أي اتصال فشل تراجعه ويجرّب بديلاً عند فشل اتصال التنظيف فقط دون إخفاء الخطأ الأصلي. */
async function withCommittedFixture(
  fn: (fx: Fx, c1: PoolClient, c2: PoolClient) => Promise<void>,
): Promise<void> {
  const c1 = await getPool().connect();
  let c2: PoolClient;
  try {
    c2 = await getPool().connect();
  } catch (err) {
    c1.release();
    throw err;
  }
  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  const errors: unknown[] = [];
  const released = new Set<PoolClient>();
  /** يحرّر الاتصال مرة واحدة فقط ويدمّره عند تمرير خطأ اتصال أو تراجع. */
  const releaseOnce = (c: PoolClient, err?: unknown) => {
    if (released.has(c)) return;
    released.add(c);
    c.release(err !== undefined && err !== null ? (err as Error) : undefined);
  };
  let fx: Fx | null = null;
  const userIds: string[] = [];
  try {
    await c1.query("begin");
    await actAsSuperuser(c1);
    const sql = `with co as (insert into public.companies (name_ar, name_en, slug, status) values ($1, $2, $3, 'active') returning id)
      insert into public.company_domains (company_id, host, kind, is_primary, verification_status)
      select id, $4, 'subdomain', true, 'verified' from co returning company_id as id`;
    const cid = (
      await c1.query<{ id: string }>(sql, [
        `شركة ${tag}`,
        `Conc ${tag}`,
        `co-c359-${tag}`,
        `co-c359-${tag}.ijary.app`,
      ])
    ).rows[0].id;
    const [ownerId, secondAdminId] = [
      await insertStaff(c1, cid, "admin"),
      await insertStaff(c1, cid, "admin"),
    ];
    await c1.query(`update public.profiles set is_company_owner = true where id = $1`, [ownerId]);
    const [candidateId, tenantId, platformAdminId] = [
      await insertStaff(c1, cid, "admin", ["tenant"]),
      await insertTenant(c1, cid, "seed"),
      await seedPlatformAdmin(c1),
    ];
    await c1.query(`update public.profiles set tenant_id = $1 where id = $2`, [
      tenantId,
      candidateId,
    ]);
    await c1.query(INS_LINK, [cid, candidateId, tenantId]);
    userIds.push(ownerId, secondAdminId, candidateId, platformAdminId);
    await c1.query("commit");
    fx = { companyId: cid, secondAdminId, candidateId, tenantId, platformAdminId };
    await fn(fx, c1, c2);
  } catch (err) {
    errors.push(err);
  } finally {
    const [rb1, rb2] = await Promise.all([safeRollback(c1), safeRollback(c2)]);
    if (rb1 !== null) {
      errors.push(rb1);
      releaseOnce(c1, rb1);
    }
    if (rb2 !== null) {
      errors.push(rb2);
      releaseOnce(c2, rb2);
    }
    if (fx) {
      const queue = [c1, c2].filter((c) => !released.has(c));
      let triedFresh = false;
      while (queue.length > 0 || !triedFresh) {
        let cl = queue.shift() ?? null;
        const isFresh = cl === null;
        if (cl === null) {
          triedFresh = true;
          try {
            cl = await getPool().connect();
          } catch (err) {
            errors.push(err);
            break;
          }
        }
        try {
          await runFixtureCleanup(cl, fx, userIds);
          if (isFresh) releaseOnce(cl);
          break;
        } catch (err) {
          errors.push(err);
          const rb = await safeRollback(cl);
          if (rb !== null) {
            errors.push(rb);
            releaseOnce(cl, rb);
          } else if (isConnectionError(err)) {
            releaseOnce(cl, err);
          } else {
            if (isFresh) releaseOnce(cl);
            break;
          }
          if (!isConnectionError(err)) break;
        }
      }
    }
    releaseOnce(c1);
    releaseOnce(c2);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Fixture test/rollback/cleanup failed");
}

describe("359 hardening: security, markers & claims (Threads #1–#4)", () => {
  test("trigger function is security definer owned by postgres with EXECUTE revoked from app roles", async () => {
    await withRollback(async (c) => {
      const meta = `select p.prosecdef, pg_get_userbyid(p.proowner) as owner from pg_proc p where p.oid = $1::regprocedure`;
      expect((await c.query(meta, [TRIGGER_FN])).rows).toEqual([
        { prosecdef: true, owner: "postgres" },
      ]);
      for (const role of APP_ROLES) {
        const q = `select has_function_privilege($1, $2::regprocedure, 'EXECUTE') as ok`;
        expect(
          (await c.query<{ ok: boolean }>(q, [role, TRIGGER_FN])).rows[0].ok,
          `${role} exec`,
        ).toBe(false);
      }
    });
  });

  test("privileged deleting_company marker skips cleanup on DELETE but still cleans on role UPDATE", async () => {
    await withRollback(async (c) => {
      const { A } = await seedTwoCompanies(c);
      const [renter, tid] = [A.users.tenant, A.users.tenant.tenantId!];
      await actAsSuperuser(c);
      await c.query(INS_LINK, [A.id, renter.id, tid]);
      await setGuc(c, "ijary.deleting_company", A.id);
      expect(await delTenant(c, A.id, renter.id)).toBe(1);
      expect(await readLinks(c, A.id, renter.id)).toEqual({ portalTenantId: tid, linkCount: 1 });
      await c.query(INS_ROLE, [A.id, renter.id, "tenant"]);
      await c.query(
        `update public.user_roles set role = 'readonly'::public.app_role where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`,
        [A.id, renter.id],
      );
      expect(await readLinks(c, A.id, renter.id)).toEqual(CLEARED);
    });
  });

  test.each([
    { mode: "admin" as const, guc: "ijary.deleting_company" as const },
    { mode: "service" as const, guc: "ijary.deleting_company" as const },
    { mode: "admin" as const, guc: "ijary.deleting_user" as const },
    { mode: "service" as const, guc: "ijary.deleting_user" as const },
    { mode: "nonApi" as const, guc: "ijary.deleting_user" as const },
    { mode: "conflict" as const, guc: "ijary.deleting_user" as const },
  ])("$mode setting $guc cannot bypass cleanup", async ({ mode, guc }) => {
    await withRollback(async (c) => {
      const { A } = await seedTwoCompanies(c);
      const r = A.users.tenant;
      await actAsSuperuser(c);
      await c.query(INS_LINK, [A.id, r.id, r.tenantId!]);
      const val = guc === "ijary.deleting_company" ? A.id : r.id;
      await attemptGucBypass(c, mode, guc, val, A.id, A.users.admin.id, r.id);
      expect(await readLinks(c, A.id, r.id)).toEqual(CLEARED);
    });
  });

  // Regression (#35): disable 358's BEFORE trigger inside this rolled-back transaction so only 359 runs.
  test.each([
    { caseName: "malformed JSON in request.jwt.claims", code: "22P02", msg: undefined },
    { caseName: "missing company context", code: "42501", msg: "COMPANY_REQUIRED" },
    { caseName: "mismatched company context", code: "42501", msg: "COMPANY_REQUIRED" },
  ])(
    "isolated 359 guard fails closed on $caseName without 358 intercepting",
    async ({ caseName, code, msg }) => {
      await withRollback(async (c) => {
        const { A, B } = await seedTwoCompanies(c);
        const [renter, tid] = [A.users.tenant, A.users.tenant.tenantId!];
        await actAsSuperuser(c);
        await c.query(INS_LINK, [A.id, renter.id, tid]);
        await c.query(
          `alter table public.user_roles disable trigger user_roles_protect_owner_tenant_role`,
        );
        const states = await c.query<{ tgname: string; tgenabled: string }>(
          `select tgname, tgenabled::text from pg_trigger where tgrelid = 'public.user_roles'::regclass and tgname in ('user_roles_protect_owner_tenant_role', 'user_roles_cleanup_tenant_links')`,
        );
        expect(Object.fromEntries(states.rows.map((r) => [r.tgname, r.tgenabled]))).toEqual({
          user_roles_protect_owner_tenant_role: "D",
          user_roles_cleanup_tenant_links: "O",
        });
        if (caseName === "malformed JSON in request.jwt.claims") {
          await setGuc(c, "ijary.deleting_user", renter.id);
          await setGuc(c, "request.jwt.claims", "{not-json");
        } else {
          // Keep DB session privileged so RLS never hides the row, while role='none' makes 359 read the JWT role claim.
          await setGuc(c, "role", "none");
          const claims =
            caseName === "missing company context"
              ? { role: "company_service" }
              : { role: "company_service", company_id: B.id };
          await setGuc(c, "request.jwt.claims", JSON.stringify(claims));
        }
        const err = toPgError(await captureRaiseError(c, () => delTenant(c, A.id, renter.id)));
        expect(err.code).toBe(code);
        if (msg) expect(err.message).toContain(msg);
        expect(await readLinks(c, A.id, renter.id)).toEqual({ portalTenantId: tid, linkCount: 1 });
        const roleCheck = `select 1 from public.user_roles where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;
        expect((await c.query(roleCheck, [A.id, renter.id])).rowCount).toBe(1);
      });
    },
  );

  test("real platform_delete_company_user cascades and removes user cleanly", async () => {
    await withRollback(async (c) => {
      const { A } = await seedTwoCompanies(c);
      const r = A.users.tenant;
      await actAsSuperuser(c);
      await c.query(INS_LINK, [A.id, r.id, r.tenantId!]);
      const actorId = await seedPlatformAdmin(c);
      await actAs(c, "service_role");
      await c.query(DEL_USER_RPC, [A.id, r.id, actorId]);
      expect(await readLinks(c, A.id, r.id)).toEqual(CLEARED);
      expect((await c.query(`select 1 from auth.users where id = $1`, [r.id])).rowCount).toBe(0);
    });
  });
});

describe("359 hardening: self-revoke, multi-link parity & UPDATE columns (Astra, Threads #7 & #8)", () => {
  test("staff with users.delete only clears own links on role delete; direct profile update stays blocked", async () => {
    await withRollback(async (c) => {
      const { A } = await seedTwoCompanies(c);
      const [uid, tid] = [
        await insertStaff(c, A.id, "accountant", ["tenant"]),
        await insertTenant(c, A.id, "self"),
      ];
      await actAsSuperuser(c);
      await c.query(
        `insert into public.role_permissions (company_id, role, permission_code) values ($1, 'accountant'::public.app_role, 'users.delete') on conflict do nothing`,
        [A.id],
      );
      await c.query(`update public.profiles set tenant_id = $1 where id = $2`, [tid, uid]);
      await c.query(INS_LINK, [A.id, uid, tid]);
      await runAsUser(c, { id: uid }, async () => {
        const perm = await c.query(
          `select public.has_permission($1, 'users.delete') as d, public.has_permission($1, 'users.update') as u`,
          [uid],
        );
        expect(perm.rows[0]).toEqual({ d: true, u: false });
        // Direct profile update must stay blocked even if the caller spoofs the trigger GUC.
        await setGuc(c, "ijary.clearing_revoked_tenant_link", uid);
        await c.query(`update public.profiles set tenant_id = null where id = $1`, [uid]);
      });
      expect((await readLinks(c, A.id, uid)).portalTenantId).toBe(tid);
      await runAsUser(c, { id: uid }, async () => {
        await setGuc(c, "ijary.clearing_revoked_tenant_link", "");
        expect(await delTenant(c, A.id, uid)).toBe(1);
      });
      expect(await readLinks(c, A.id, uid)).toEqual(CLEARED);
    });
  });

  test("revoking tenant clears profiles.tenant_id and ALL user_tenants rows while preserving accountant role", async () => {
    await withRollback(async (c) => {
      const { A } = await seedTwoCompanies(c);
      const [t1, t2] = [await insertTenant(c, A.id, "m1"), await insertTenant(c, A.id, "m2")];
      const [dual, pure] = [
        await insertStaff(c, A.id, "accountant", ["tenant"]),
        await insertStaff(c, A.id, "accountant"),
      ];
      await actAsSuperuser(c);
      await c.query(`update public.profiles set tenant_id = $1 where id = $2`, [t1, dual]);
      for (const [u, t] of [
        [dual, t1],
        [dual, t2],
        [pure, t1],
      ])
        await c.query(INS_LINK, [A.id, u, t]);
      await runAsUser(c, A.users.admin, async () => expect(await delTenant(c, A.id, dual)).toBe(1));
      expect(await readLinks(c, A.id, dual)).toEqual(CLEARED);
      const r = await c.query<{ role: string }>(
        `select role::text from public.user_roles where company_id = $1 and user_id = $2`,
        [A.id, dual],
      );
      expect(r.rows).toEqual([{ role: "accountant" }]);
      expect((await readLinks(c, A.id, pure)).linkCount).toBe(1);
    });
  });

  test("UPDATE changing user_id or company_id clears old links only; no-op UPDATE preserves links", async () => {
    await withRollback(async (c) => {
      const { A, B } = await seedTwoCompanies(c);
      const [oldU, newU, tOld] = [A.users.tenant, A.users.collector, A.users.tenant.tenantId!];
      const tNew = await insertTenant(c, A.id, "new");
      await actAsSuperuser(c);
      await c.query(INS_LINK, [A.id, oldU.id, tOld]);
      await c.query(`update public.profiles set tenant_id = $1 where id = $2`, [tNew, newU.id]);
      await c.query(INS_LINK, [A.id, newU.id, tNew]);
      const r1 = `${UPD_ROLE} role = 'tenant'::public.app_role where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;
      await c.query(r1, [A.id, oldU.id]);
      expect(await readLinks(c, A.id, oldU.id)).toEqual({ portalTenantId: tOld, linkCount: 1 });
      await c.query(`${UPD_ROLE} user_id = $1 ${WHERE_TENANT}`, [newU.id, A.id, oldU.id]);
      expect(await readLinks(c, A.id, oldU.id)).toEqual(CLEARED);
      expect(await readLinks(c, A.id, newU.id)).toEqual({ portalTenantId: tNew, linkCount: 1 });
      await c.query(INS_LINK, [B.id, newU.id, await insertTenant(c, B.id, "dest")]);
      await c.query(`${UPD_ROLE} company_id = $1 ${WHERE_TENANT}`, [B.id, A.id, newU.id]);
      expect(await readLinks(c, A.id, newU.id)).toEqual(CLEARED);
      expect(await readLinks(c, B.id, newU.id)).toEqual({ portalTenantId: null, linkCount: 1 });
    });
  });
});

describe("359 hardening: two-connection concurrency (Threads #5 & #6)", () => {
  test("Thread #5a: platform_delete_company_user profile lock makes concurrent tenant DELETE fail fast with 55P03", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAsSuperuser(c1);
      await c1.query(`select 1 from public.profiles where id = $1 for update`, [fx.candidateId]);
      const setup = () => actAsCompanyUser(c2, fx.secondAdminId);
      const del = () => delTenant(c2, fx.companyId, fx.candidateId);
      expect((await runNoWaitProbe(c2, setup, del))?.code).toBe("55P03");
      await actAs(c1, "service_role");
      await c1.query(DEL_USER_RPC, [fx.companyId, fx.candidateId, fx.platformAdminId]);
      await c1.query("commit");
    });
  });

  test("Thread #5b: open tenant DELETE blocks platform_delete_company_user (proven via pg_blocking_pids) then both finish", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      const getPid = (c: PoolClient) => c.query<{ pid: number }>(`select pg_backend_pid() as pid`);
      const [c1Pid, c2Pid, obs] = [
        (await getPid(c1)).rows[0].pid,
        (await getPid(c2)).rows[0].pid,
        await getPool().connect(),
      ];
      let [c1Err, obsErr]: [unknown, unknown] = [null, null];
      try {
        await c2.query("begin");
        await actAsCompanyUser(c2, fx.secondAdminId);
        expect(await delTenant(c2, fx.companyId, fx.candidateId)).toBe(1);
        const c1Promise = (async () => {
          await c1.query("begin; set local statement_timeout = '5s';");
          await actAs(c1, "service_role");
          await c1.query(DEL_USER_RPC, [fx.companyId, fx.candidateId, fx.platformAdminId]);
        })().catch((err) => (c1Err = err));
        await waitUntilBlockedBy(obs, c1Pid, c2Pid);
        expect(c1Err).toBeNull();
        await c2.query("commit");
        await c1Promise;
        expect(c1Err).toBeNull();
        await c1.query("commit");
        await actAsSuperuser(c1);
        expect(
          (await c1.query(`select 1 from auth.users where id = $1`, [fx.candidateId])).rowCount,
        ).toBe(0);
      } catch (err) {
        obsErr = err;
        throw err;
      } finally {
        obs.release(obsErr ? (obsErr as Error) : undefined);
      }
    });
  });

  test("Thread #6: ownership transfer in flight gives 55P03 on tenant DELETE, then 42501 COMPANY_OWNER_PROTECTED", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAs(c1, "service_role");
      await c1.query(SET_OWNER_RPC, [fx.companyId, fx.candidateId, fx.platformAdminId]);
      const setup = () => actAsCompanyUser(c2, fx.secondAdminId);
      const del = () => delTenant(c2, fx.companyId, fx.candidateId);
      expect((await runNoWaitProbe(c2, setup, del))?.code).toBe("55P03");
      await c1.query("commit");
      const after = await runNoWaitProbe(c2, setup, del);
      expect(after?.code).toBe("42501");
      expect(after?.message).toContain("COMPANY_OWNER_PROTECTED");
      await actAsSuperuser(c1);
      const exp = { portalTenantId: fx.tenantId, linkCount: 1 };
      expect(await readLinks(c1, fx.companyId, fx.candidateId)).toEqual(exp);
      const q = `select 1 from public.user_roles where company_id = $1 and user_id = $2 and role = 'tenant'::public.app_role`;
      expect((await c1.query(q, [fx.companyId, fx.candidateId])).rowCount).toBe(1);
    });
  });
});
