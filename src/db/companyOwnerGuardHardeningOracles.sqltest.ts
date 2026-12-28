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
  setCompanyClaimContext,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

interface PgErrorShape {
  code?: string;
  message: string;
}

interface OracleConcurrencyFixture {
  companyId: string;
  secondAdminId: string;
  candidateId: string;
  extraUserId: string;
  tenantId: string;
  platformAdminId: string;
}

const INS_LINK = `insert into public.user_tenants (user_id, tenant_id) values ($1, $2)`;
const DEL_LINK = `delete from public.user_tenants where user_id = $1 and tenant_id = $2`;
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

/**
 * ينشئ مستخدم موظف مع أدواره وملفه الشخصي داخل الشركة لاختبارات التزامن الملتزمة.
 */
async function insertStaffUser(
  client: PoolClient,
  companyId: string,
  role: "admin" | "accountant",
  opts: { isOwner?: boolean; extraRoles?: Array<"tenant"> } = {},
): Promise<string> {
  const id = await insertBareCompanyUser(client, companyId);
  if (opts.isOwner) {
    await client.query(`update public.profiles set is_company_owner = true where id = $1`, [id]);
  }
  for (const r of [role, ...(opts.extraRoles ?? [])]) {
    await client.query(INS_ROLE, [companyId, id, r]);
  }
  return id;
}

/**
 * ينفّذ عبارة تعديل داخل معاملة مستقلة مع تعطيل `lock_timeout` وسقف `statement_timeout` قصير لإثبات رفض `NOWAIT` الفوري.
 */
async function runNoWaitProbe(
  client: PoolClient,
  setup: () => Promise<void>,
  run: () => Promise<unknown>,
): Promise<PgErrorShape | null> {
  await client.query("begin");
  try {
    await client.query(`set local lock_timeout = '0'; set local statement_timeout = '3s'`);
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
 * ينتظر حتى يثبت `pg_blocking_pids` أن `blockerPid` يحجب `blockedPid` فعلياً ضمن مهلة محدودة.
 */
async function waitUntilBlockedBy(
  obs: PoolClient,
  blockedPid: number,
  blockerPid: number,
): Promise<void> {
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

/**
 * يهيّئ بيانات شركة ملتزمة على اتصالين منفصلين ثم يحذفها مع `platform_audit_log` دون ابتلاع الأخطاء.
 */
async function withCommittedFixture(
  fn: (fx: OracleConcurrencyFixture, c1: PoolClient, c2: PoolClient) => Promise<void>,
): Promise<void> {
  const pool = getPool();
  const [c1, c2] = await Promise.all([pool.connect(), pool.connect()]);
  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  let fx: OracleConcurrencyFixture | null = null;
  let primaryErr: unknown = null;
  let cleanupErr: unknown = null;
  const userIds: string[] = [];
  try {
    await c1.query("begin");
    await actAsSuperuser(c1);
    const { rows } = await c1.query<{ id: string }>(
      `insert into public.companies (name_ar, name_en, slug, status) values ($1, $2, $3, 'active') returning id`,
      [`شركة تدقيق ${tag}`, `Oracle Co ${tag}`, `co-oracle-${tag}`],
    );
    const companyId = rows[0].id;
    await c1.query(
      `insert into public.company_domains (company_id, host, kind, is_primary, verification_status) values ($1, $2, 'subdomain', true, 'verified')`,
      [companyId, `co-oracle-${tag}.ijary.app`],
    );
    const ownerId = await insertStaffUser(c1, companyId, "admin", { isOwner: true });
    const secondAdminId = await insertStaffUser(c1, companyId, "admin");
    const candidateId = await insertStaffUser(c1, companyId, "admin", { extraRoles: ["tenant"] });
    const extraUserId = await insertStaffUser(c1, companyId, "accountant", {
      extraRoles: ["tenant"],
    });
    const { rows: tRows } = await c1.query<{ id: string }>(
      `insert into public.tenants (code, company_id, name, lifecycle) values ($1, $2, $3, 'active'::public.tenant_lifecycle) returning id`,
      [`T-ORACLE-${tag}`, companyId, `مستأجر ${tag}`],
    );
    const tenantId = tRows[0].id;
    const platformAdminId = await seedPlatformAdmin(c1);
    userIds.push(ownerId, secondAdminId, candidateId, extraUserId, platformAdminId);
    await c1.query(INS_LINK, [extraUserId, tenantId]);
    await c1.query("commit");
    fx = { companyId, secondAdminId, candidateId, extraUserId, tenantId, platformAdminId };
    await fn(fx, c1, c2);
  } catch (err) {
    primaryErr = err;
  } finally {
    await c1.query("rollback").catch(() => {});
    await c2.query("rollback").catch(() => {});
    if (fx) {
      try {
        const q = (s: string, p?: unknown[]) => c1.query(s, p);
        await q("begin");
        await actAsSuperuser(c1);
        await q(`select set_config('ijary.deleting_company', $1, true)`, [fx.companyId]);
        await q(`set local session_replication_role = replica`);
        await q(`delete from public.platform_audit_log where company_id = $1`, [fx.companyId]);
        await q(`set local session_replication_role = origin`);
        for (const t of ["user_tenants", "user_roles", "profiles", "tenants", "company_domains"]) {
          await q(`delete from public.${t} where company_id = $1`, [fx.companyId]);
        }
        await q(`delete from public.platform_admins where user_id = $1`, [fx.platformAdminId]);
        await q(`delete from auth.users where id = any($1::uuid[])`, [userIds]);
        await q(`delete from public.companies where id = $1`, [fx.companyId]);
        const { rows } = await q(
          `select count(*)::int as n from public.platform_audit_log where company_id = $1`,
          [fx.companyId],
        );
        expect(rows[0].n).toBe(0);
        await q("commit");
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
  // Verifies 358's gate below `max_staff_users`; the pre-existing `company_staff_limit_user_role`
  // trigger (`323_company_limits.sql`) is tracked in https://github.com/lolotam/ijary-Danat/issues/33.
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

describe("358_company_owner_guard_hardening oracles: Round 3 fixes", () => {
  // P2 #1: `company_service` UPDATE must lock `new.user_id` before re-reading `is_company_owner`
  // (expected RED against head a37ac56 until the trigger locks `new.user_id`).
  test("company_service UPDATE on user_tenants targeting candidate during ownership transfer fails fast with 55P03", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      await c1.query("begin");
      await actAs(c1, "service_role");
      await c1.query(`select public.platform_set_company_owner($1, $2, $3, false)`, [
        fx.companyId,
        fx.candidateId,
        fx.platformAdminId,
      ]);
      const err = await runNoWaitProbe(
        c2,
        () => actAsCompanyService(c2, fx.companyId),
        () =>
          c2.query(
            `update public.user_tenants set user_id = $1 where user_id = $2 and tenant_id = $3`,
            [fx.candidateId, fx.extraUserId, fx.tenantId],
          ),
      );
      expect(err?.code).toBe("55P03");
      expect(err?.message).toMatch(/could not obtain lock/i);
      expect(err?.message).not.toMatch(/lock timeout/i);
    });
  });

  // P2 #3a (5d): real `platform_delete_company_user` interleaving against open `user_roles` tenant DELETE.
  test("5d: platform_delete_company_user waits cleanly behind open user_roles tenant DELETE with no 40P01 deadlock", async () => {
    await withCommittedFixture(async (fx, c1, c2) => {
      const getPid = (c: PoolClient) => c.query<{ pid: number }>(`select pg_backend_pid() as pid`);
      const c1Pid = (await getPid(c1)).rows[0].pid;
      const c2Pid = (await getPid(c2)).rows[0].pid;
      const obs = await getPool().connect();
      let c1EarlyErr: unknown = null;
      let c1Promise: Promise<void> | null = null;
      let c2Done = false;
      let primaryErr: unknown = null;
      try {
        await c2.query("begin");
        await actAsCompanyUser(c2, fx.secondAdminId);
        const delRes = await c2.query(DEL_ROLE, [fx.companyId, fx.candidateId]);
        expect(delRes.rowCount).toBe(1);

        c1Promise = (async () => {
          await c1.query("begin");
          await c1.query(`set local statement_timeout = '5s'`);
          await actAs(c1, "service_role");
          await c1.query(`select public.platform_delete_company_user($1, $2, $3)`, [
            fx.companyId,
            fx.candidateId,
            fx.platformAdminId,
          ]);
        })().catch((err) => {
          c1EarlyErr = err;
        });

        await waitUntilBlockedBy(obs, c1Pid, c2Pid);
        expect(c1EarlyErr).toBeNull();

        await c2.query("commit");
        c2Done = true;
        await c1Promise;
        expect(c1EarlyErr).toBeNull();
        await c1.query("commit");

        await actAsSuperuser(c1);
        const left = await c1.query(`select 1 from auth.users where id = $1`, [fx.candidateId]);
        expect(left.rowCount).toBe(0);
      } catch (err) {
        primaryErr = err;
        throw err;
      } finally {
        if (!c2Done) {
          await c2.query("rollback").catch(() => {});
        }
        if (c1Promise) {
          await c1Promise;
        }
        obs.release(primaryErr ? (primaryErr as Error) : undefined);
      }
    });
  });

  // P2 #3b: genuine `role = 'authenticated'` with spoofed `jwt.role = 'company_service'` claim.
  test("authenticated role with spoofed company_service JWT claim resolves company A and enforces owner guards", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      await client.query(`update public.profiles set is_company_owner = true where id = $1`, [
        A.users.admin.id,
      ]);
      await client.query(INS_ROLE, [A.id, A.users.admin.id, "tenant"]);
      await client.query(INS_LINK, [A.users.admin.id, A.users.tenant.tenantId!]);
      // Grant accountant admin + required permissions so guards run instead of missing-permission RLS denials.
      await client.query(INS_ROLE, [A.id, A.users.accountant.id, "admin"]);
      for (const perm of ["users.delete", "users.assign_tenants", "users.update"]) {
        await client.query(
          `insert into public.role_permissions (company_id, role, permission_code)
           values ($1, 'accountant'::public.app_role, $2)
           on conflict (company_id, role, permission_code) do nothing`,
          [A.id, perm],
        );
      }

      const claims = JSON.stringify({
        role: "company_service",
        sub: A.users.accountant.id,
        company_id: B.id,
        allow_suspended: true,
      });
      await client.query(
        `select set_config('request.jwt.claims', $1, true),
                                 set_config('request.jwt.claim.sub', $2, true),
                                 set_config('request.jwt.claim.role', 'company_service', true)`,
        [claims, A.users.accountant.id],
      );
      await client.query(`set local role authenticated`);
      const { rows: ctxRows } = await client.query<{
        request_role: string;
        jwt_role: string;
        resolved_company: string;
      }>(
        `select current_setting('role', true) as request_role, current_setting('request.jwt.claims', true)::jsonb ->> 'role' as jwt_role, public.current_company_id() as resolved_company`,
      );
      expect(ctxRows[0]).toEqual({
        request_role: "authenticated",
        jwt_role: "company_service",
        resolved_company: A.id,
      });
      const bTenant = B.users.tenant.tenantId!;
      const aTenant = A.users.tenant.tenantId!;
      const cases: Array<[string, unknown[], string]> = [
        [INS_LINK, [B.users.collector.id, bTenant], "COMPANY_REQUIRED"],
        [INS_ROLE, [B.id, B.users.collector.id, "tenant"], "COMPANY_REQUIRED"],
        [DEL_ROLE, [A.id, A.users.admin.id], "COMPANY_OWNER_PROTECTED"],
        [INS_LINK, [A.users.admin.id, aTenant], "COMPANY_OWNER_PROTECTED"],
        [DEL_LINK, [A.users.admin.id, aTenant], "COMPANY_OWNER_PROTECTED"],
      ];
      for (const [sql, params, msg] of cases) {
        await expectGuardError(client, () => client.query(sql, params), msg);
      }
    });
  });
});
