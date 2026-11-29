import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import {
  actAs,
  actAsSuperuser,
  captureRaise,
  closePool,
  seedContract,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

/** الجداول ذات `company_id` التي تبقى بعد حذف الشركة عمداً (سجل تدقيق دائم). */
const RETAINED_TABLES = ["platform_audit_log"];

/**
 * يقرأ اسمَي الشركة كما خزّنهما الـ fixture ليُستخدما في تأكيد الحذف.
 */
async function companyNames(
  client: PoolClient,
  companyId: string,
): Promise<{ name_ar: string; name_en: string }> {
  const { rows } = await client.query<{ name_ar: string; name_en: string }>(
    `select name_ar, name_en from public.companies where id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يستدعي دالة بدء الحذف بدور `service_role` كما يفعل خادم المنصة، ويعيد ردّها.
 *
 * As with `deleteAsPlatform`, the caller restores the identity.
 */
async function beginAsPlatform(
  client: PoolClient,
  companyId: string,
  confirmName: string,
  actorId: string | null,
): Promise<{ company_id: string; deletion_started_at: string | null }> {
  await actAs(client, "service_role");
  const { rows } = await client.query<{
    begun: { company_id: string; deletion_started_at: string | null };
  }>(`select public.platform_begin_company_deletion($1, $2, $3) as begun`, [
    companyId,
    confirmName,
    actorId,
  ]);
  return rows[0].begun;
}

/**
 * يستدعي دالة إلغاء الحذف بدور `service_role` كما يفعل خادم المنصة.
 */
async function cancelAsPlatform(
  client: PoolClient,
  companyId: string,
  actorId: string | null,
): Promise<void> {
  await actAs(client, "service_role");
  await client.query(`select public.platform_cancel_company_deletion($1, $2)`, [
    companyId,
    actorId,
  ]);
}

/**
 * يغلق محاولة الحذف المفتوحة للشركة بدور `service_role`، كما يفعل الخادم بعد أن تجيب كل طلبات التخزين.
 */
async function endAttemptAsPlatform(client: PoolClient, companyId: string): Promise<void> {
  await actAs(client, "service_role");
  await client.query(
    `select public.platform_end_company_deletion_attempt(
       $1, (select deletion_attempt_at from public.companies where id = $1))`,
    [companyId],
  );
}

/**
 * يقرأ علامة بدء الحذف وأفعال التدقيق الخاصة بالحذف لشركة واحدة.
 */
async function deletionTrail(
  client: PoolClient,
  companyId: string,
): Promise<{ startedAt: string | null; actions: string[] }> {
  const { rows } = await client.query<{ deletion_started_at: string | null }>(
    `select deletion_started_at from public.companies where id = $1`,
    [companyId],
  );
  const { rows: audit } = await client.query<{ action: string }>(
    `select action from public.platform_audit_log
      where company_id = $1 and action like 'company.delete%' order by created_at, action desc`,
    [companyId],
  );
  return {
    startedAt: rows[0]?.deletion_started_at ?? null,
    actions: audit.map((row) => row.action),
  };
}

/**
 * يستدعي دالة الحذف بدور `service_role` كما يفعل خادم المنصة، بوقت آخر محاولة حذف للشركة.
 *
 * The server passes the attempt time its begin returned; the latest one on
 * the row is that value here. The caller restores the identity with
 * `actAsSuperuser`: after a raise the transaction is aborted until
 * `captureRaise` rolls back its savepoint, so a reset here would replace the
 * real error with "transaction is aborted".
 */
async function deleteAsPlatform(
  client: PoolClient,
  companyId: string,
  confirmName: string,
  actorId: string | null,
): Promise<void> {
  await actAs(client, "service_role");
  await client.query(
    `select public.platform_delete_empty_company($1, $2, $3,
       (select deletion_attempt_at from public.companies where id = $1))`,
    [companyId, confirmName, actorId],
  );
}

/**
 * يعدّ صفوف الشركة في كل جدول من قائمة الحذف ويعيد الجداول التي ما زالت تحوي صفوفاً.
 */
async function tablesStillHolding(client: PoolClient, companyId: string): Promise<string[]> {
  const { rows } = await client.query<{ tables: string[] }>(
    `select public.company_purge_tables() as tables`,
  );
  const holding: string[] = [];
  for (const table of rows[0].tables) {
    const { rows: counted } = await client.query<{ n: number }>(
      `select count(*)::int as n from public.${table} where company_id = $1`,
      [companyId],
    );
    if (counted[0].n > 0) holding.push(table);
  }
  return holding;
}

describe("two-phase company deletion (migrations 346, 347)", () => {
  test("deletes an empty suspended company, its users and rows; keeps audit history and company B", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client, { statusA: "suspended" });
      await client.query(
        `update public.profiles set is_company_owner = true where id = $1 and company_id = $2`,
        [A.users.admin.id, A.id],
      );
      const { name_en } = await companyNames(client, A.id);
      // D8: the subscription immutability trigger must yield to the delete.
      await client.query(
        `insert into public.company_subscriptions (company_id, plan_name, price, period_start, renewal_date)
         values ($1, 'basic', 10, current_date, current_date + 30)`,
        [A.id],
      );
      await client.query(
        `insert into public.platform_audit_log (company_id, action, entity, entity_id)
         values ($1::uuid, 'company.suspend', 'company', $2::text)`,
        [A.id, A.id],
      );
      const { rows: bBefore } = await client.query<{ n: number }>(
        `select count(*)::int as n from public.profiles where company_id = $1`,
        [B.id],
      );
      const userIds = Object.values(A.users).map((user) => user.id);
      const actorId = await seedPlatformAdmin(client);

      await beginAsPlatform(client, A.id, `  ${name_en} `, actorId);
      await deleteAsPlatform(client, A.id, `  ${name_en} `, actorId);
      await actAsSuperuser(client);

      expect(await tablesStillHolding(client, A.id)).toEqual([]);
      const { rows: company } = await client.query(`select 1 from public.companies where id = $1`, [
        A.id,
      ]);
      expect(company).toHaveLength(0);
      const { rows: users } = await client.query(`select 1 from auth.users where id = any($1)`, [
        userIds,
      ]);
      expect(users).toHaveLength(0);
      const { rows: slug } = await client.query(
        `select 1 from public.reserved_slugs where slug = $1`,
        [A.slug],
      );
      expect(slug).toHaveLength(1);
      const { rows: audit } = await client.query<{ action: string; actor_id: string | null }>(
        `select action, actor_id from public.platform_audit_log where company_id = $1 order by action`,
        [A.id],
      );
      expect(audit).toEqual([
        { action: "company.delete", actor_id: actorId },
        { action: "company.delete_started", actor_id: actorId },
        { action: "company.suspend", actor_id: null },
      ]);
      const { rows: bAfter } = await client.query<{ n: number }>(
        `select count(*)::int as n from public.profiles where company_id = $1`,
        [B.id],
      );
      expect(bAfter[0].n).toBe(bBefore[0].n);
    });
  });

  test("deletes a company that sent a test email (migration 351)", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_en } = await companyNames(client, A.id);
      for (const companyId of [A.id, B.id]) {
        await client.query(
          `insert into public.email_test_reservations (company_id, recipient, option)
           values ($1, 'test@example.com', 'platform')`,
          [companyId],
        );
      }
      const actorId = await seedPlatformAdmin(client);

      await beginAsPlatform(client, A.id, name_en, actorId);
      await deleteAsPlatform(client, A.id, name_en, actorId);
      await actAsSuperuser(client);

      const { rows: company } = await client.query(`select 1 from public.companies where id = $1`, [
        A.id,
      ]);
      expect(company).toHaveLength(0);
      const { rows: reservations } = await client.query<{ a: number; b: number }>(
        `select count(*) filter (where company_id = $1)::int as a,
                count(*) filter (where company_id = $2)::int as b
           from public.email_test_reservations`,
        [A.id, B.id],
      );
      expect(reservations[0]).toEqual({ a: 0, b: 1 });
    });
  });

  test.each([
    ["an active company", "active", "name", "COMPANY_NOT_SUSPENDED"],
    ["a wrong confirm name", "suspended", "wrong", "CONFIRM_NAME_MISMATCH"],
    ["a blank confirm name", "suspended", "blank", "CONFIRM_NAME_MISMATCH"],
    ["a name padded with a tab", "suspended", "tab", "CONFIRM_NAME_MISMATCH"],
    ["an unknown company id", "suspended", "unknown", "COMPANY_NOT_FOUND"],
  ] as const)("begin refuses %s and marks nothing", async (_label, status, nameMode, expected) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: status });
      const { name_ar } = await companyNames(client, A.id);
      const target = nameMode === "unknown" ? "00000000-0000-4000-8000-000000000001" : A.id;
      const confirm = {
        name: name_ar,
        wrong: `${name_ar} x`,
        blank: "  ",
        tab: `${name_ar}\t`,
        unknown: name_ar,
      }[nameMode];

      const actorId = await seedPlatformAdmin(client);

      const message = await captureRaise(client, () =>
        beginAsPlatform(client, target, confirm, actorId),
      );
      await actAsSuperuser(client);
      expect(message).toContain(expected);
      expect(await deletionTrail(client, A.id)).toEqual({ startedAt: null, actions: [] });
    });
  });

  test("begin refuses an actor who is not an active platform admin", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);

      const message = await captureRaise(client, () =>
        beginAsPlatform(client, A.id, name_ar, A.users.admin.id),
      );
      await actAsSuperuser(client);
      expect(message).toContain("PLATFORM_ACTOR_REQUIRED");
      expect(await deletionTrail(client, A.id)).toEqual({ startedAt: null, actions: [] });
    });
  });

  test("begin is idempotent: a retry after the attempt ended keeps the first mark and writes no audit row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);
      const actorId = await seedPlatformAdmin(client);

      const first = await beginAsPlatform(client, A.id, name_ar, actorId);
      await endAttemptAsPlatform(client, A.id);
      const second = await beginAsPlatform(client, A.id, name_ar, actorId);
      await actAsSuperuser(client);

      expect(first.deletion_started_at).not.toBeNull();
      expect(second.deletion_started_at).toEqual(first.deletion_started_at);
      expect(await deletionTrail(client, A.id)).toEqual({
        startedAt: expect.anything(),
        actions: ["company.delete_started"],
      });
    });
  });

  test("delete refuses a company whose deletion was not started", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);
      const actorId = await seedPlatformAdmin(client);

      const message = await captureRaise(client, () =>
        deleteAsPlatform(client, A.id, name_ar, actorId),
      );
      await actAsSuperuser(client);
      expect(message).toContain("COMPANY_DELETION_NOT_STARTED");
      const { rows } = await client.query(`select 1 from public.companies where id = $1`, [A.id]);
      expect(rows).toHaveLength(1);
    });
  });

  test("delete re-checks the name even after the deletion was started", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);
      const actorId = await seedPlatformAdmin(client);
      await beginAsPlatform(client, A.id, name_ar, actorId);

      const message = await captureRaise(client, () =>
        deleteAsPlatform(client, A.id, `${name_ar} x`, actorId),
      );
      await actAsSuperuser(client);
      expect(message).toContain("CONFIRM_NAME_MISMATCH");
    });
  });

  test("cancel clears the mark with one audit row, and a second cancel changes nothing", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);
      const actorId = await seedPlatformAdmin(client);
      await beginAsPlatform(client, A.id, name_ar, actorId);
      // Cancel waits for the open attempt to end (migration 347).
      await endAttemptAsPlatform(client, A.id);

      await cancelAsPlatform(client, A.id, actorId);
      await cancelAsPlatform(client, A.id, actorId);
      await actAsSuperuser(client);

      expect(await deletionTrail(client, A.id)).toEqual({
        startedAt: null,
        actions: ["company.delete_started", "company.delete_cancelled"],
      });
      const message = await captureRaise(client, () =>
        deleteAsPlatform(client, A.id, name_ar, actorId),
      );
      await actAsSuperuser(client);
      expect(message).toContain("COMPANY_DELETION_NOT_STARTED");
    });
  });

  test("refuses a suspended company that still has a contract", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const { name_ar } = await companyNames(client, A.id);
      await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const actorId = await seedPlatformAdmin(client);

      const message = await captureRaise(client, () =>
        beginAsPlatform(client, A.id, name_ar, actorId),
      );
      await actAsSuperuser(client);
      expect(message).toContain("COMPANY_NOT_EMPTY");
    });
  });

  test.each([
    "public.platform_begin_company_deletion(uuid, text, uuid)",
    "public.platform_cancel_company_deletion(uuid, uuid)",
    "public.platform_delete_empty_company(uuid, text, uuid, timestamptz)",
    "public.platform_end_company_deletion_attempt(uuid, timestamptz)",
    "public.company_deletion_attempt_lease()",
    "public.company_deletion_stale_attempt()",
  ])("only service_role can execute %s", async (signature) => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ role: string; allowed: boolean }>(
        `select r as role, has_function_privilege(r, $1, 'execute') as allowed
           from unnest(array['anon', 'authenticated', 'company_service', 'service_role']) r`,
        [signature],
      );
      expect(Object.fromEntries(rows.map((row) => [row.role, row.allowed]))).toEqual({
        anon: false,
        authenticated: false,
        company_service: false,
        service_role: true,
      });
    });
  });

  test("a company session cannot borrow the subscription-delete bypass", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await client.query(
        `insert into public.company_subscriptions (company_id, plan_name, price, period_start, renewal_date)
         values ($1, 'basic', 10, current_date, current_date + 30)`,
        [A.id],
      );
      const message = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, async () => {
          await client.query(`select set_config('ijary.deleting_company', $1, true)`, [A.id]);
          await client.query(`delete from public.company_subscriptions where company_id = $1`, [
            A.id,
          ]);
        }),
      );
      expect(message).toMatch(/COMPANY_SUBSCRIPTION_IMMUTABLE|permission denied/);
      const { rows } = await client.query(
        `select 1 from public.company_subscriptions where company_id = $1`,
        [A.id],
      );
      expect(rows).toHaveLength(1);
    });
  });
});

describe("company archive columns (migration 346)", () => {
  test("an archived company must be suspended", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const message = await captureRaise(client, () =>
        client.query(`update public.companies set archived_at = now() where id = $1`, [A.id]),
      );
      expect(message).toContain("companies_archived_requires_suspended");
    });
  });

  test("company staff cannot archive their own company", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const message = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () =>
          client.query(`update public.companies set archived_at = now() where id = $1`, [A.id]),
        ),
      );
      expect(message).toContain("PLATFORM_COLUMNS_READ_ONLY");
    });
  });
});

describe("company deletion structure (migration 346, D9)", () => {
  test("every public table with company_id is either purged or retained", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ table_name: string }>(`
        select c.table_name
          from information_schema.columns c
          join information_schema.tables t using (table_schema, table_name)
         where c.table_schema = 'public' and c.column_name = 'company_id'
           and t.table_type = 'BASE TABLE'
         order by 1
      `);
      const { rows: listed } = await client.query<{ tables: string[] }>(
        `select public.company_purge_tables() as tables`,
      );
      const classified = new Set([...listed[0].tables, ...RETAINED_TABLES]);
      const actual = rows.map((row) => row.table_name);

      expect(actual.filter((table) => !classified.has(table))).toEqual([]);
      expect([...classified].filter((table) => !actual.includes(table))).toEqual([]);
    });
  });

  test("platform_delete_empty_company is the only public function that deletes from companies", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ proname: string; body: string }>(`
        select p.proname, p.prosrc as body
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
      `);
      const deleting = rows
        .filter((fn) =>
          /\bdelete\s+from\s+(public\.)?companies\b/i.test(
            fn.body.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " "),
          ),
        )
        .map((fn) => fn.proname);
      expect(deleting).toEqual(["platform_delete_empty_company"]);
    });
  });
});
