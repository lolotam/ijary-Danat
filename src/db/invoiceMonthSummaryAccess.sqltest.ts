import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import {
  actAsCompanyUser,
  runAsCompanyService,
  runAsUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";
import { actAs, captureRaiseError, closePool, seedContract, withRollback } from "@/db/testDb";

afterAll(closePool);

interface MonthRow {
  month: number;
  count: number;
  total: number;
  paid: number;
  outstanding: number;
  overdue: number;
}

/**
 * يحوّل القيم الرقمية الراجعة من Postgres إلى أرقام للمقارنة الدقيقة.
 */
function num(value: unknown): number {
  return Number(value ?? 0);
}

/**
 * يستدعي ملخّص الشهور ويعيد الصفوف مرتّبة بالأشهر مع تحويل الأعمدة الستة إلى أرقام.
 */
async function summary(
  client: PoolClient,
  year: number,
  propertyId: string | null,
): Promise<MonthRow[]> {
  const { rows } = await client.query(`select * from public.get_invoice_month_summary($1, $2)`, [
    year,
    propertyId,
  ]);
  return rows.map((row) => ({
    month: num(row.month),
    count: num(row.count),
    total: num(row.total),
    paid: num(row.paid),
    outstanding: num(row.outstanding),
    overdue: num(row.overdue),
  }));
}

/**
 * يبني مصفوفة من 12 صفاً صفرياً للتحقّق من العزل عبر الشركات أو غياب الفواتير.
 */
function twelveZeroRows(): MonthRow[] {
  return Array.from({ length: 12 }, (_, index) => ({
    month: index + 1,
    count: 0,
    total: 0,
    paid: 0,
    outstanding: 0,
    overdue: 0,
  }));
}

/**
 * يقرأ أعداد الصفوف في الجداول المالية والتدقيقية لشركة محدّدة لإثبات عدم وجود كتابة عند القراءة.
 */
async function rowCountsForCompany(
  client: PoolClient,
  companyId: string,
): Promise<Record<string, number>> {
  const tables = ["invoices", "invoice_items", "payments", "payment_allocations", "audit_logs"];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from public.${table} where company_id = $1`,
      [companyId],
    );
    counts[table] = Number(rows[0].n);
  }
  return counts;
}

/**
 * يتحقّق من خطأ SQLSTATE ورسالة الاستثناء المرفوعة داخل savepoint.
 */
async function expectSqlError(
  client: PoolClient,
  run: () => Promise<unknown>,
  code: string,
  messagePattern: RegExp,
): Promise<void> {
  const err = (await captureRaiseError(client, run)) as { code?: string; message?: string } | null;
  expect(err).not.toBeNull();
  expect(err?.code).toBe(code);
  expect(err?.message ?? "").toMatch(messagePattern);
}

describe("get_invoice_month_summary access, isolation and catalog contract", () => {
  test("staff from two companies see only their own figures and get 12 zero rows for the foreign property", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const fxA = await seedContract(client, {
        companyId: A.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
        units: [{ monthlyAmount: 400 }],
      });
      const fxB = await seedContract(client, {
        companyId: B.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
        units: [{ monthlyAmount: 700 }],
      });

      const invA = await client.query<{ id: string }>(
        `insert into public.invoices
           (company_id, tenant_id, contract_id, unit_id, period_year, period_month,
            issue_date, due_date, subtotal, total, paid, state, idempotency_key)
         values ($1, $2, $3, $4, 2031, 2, '2031-02-01', '2031-02-01', 400, 400, 100, 'overdue', $5)
         returning id`,
        [A.id, fxA.tenantId, fxA.contractId, fxA.unitId, `acc-a-${randomUUID()}`],
      );
      await client.query(
        `insert into public.invoice_items
           (company_id, invoice_id, line, unit_id, description_ar, description_en,
            quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
         values ($1, $2, 1, $3, 'إيجار A', 'Rent A', 1, 400, 0, 400, false, false)`,
        [A.id, invA.rows[0].id, fxA.unitId],
      );

      const invB = await client.query<{ id: string }>(
        `insert into public.invoices
           (company_id, tenant_id, contract_id, unit_id, period_year, period_month,
            issue_date, due_date, subtotal, total, paid, state, idempotency_key)
         values ($1, $2, $3, $4, 2031, 2, '2031-02-01', '2031-02-01', 700, 700, 0, 'due', $5)
         returning id`,
        [B.id, fxB.tenantId, fxB.contractId, fxB.unitId, `acc-b-${randomUUID()}`],
      );
      await client.query(
        `insert into public.invoice_items
           (company_id, invoice_id, line, unit_id, description_ar, description_en,
            quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
         values ($1, $2, 1, $3, 'إيجار B', 'Rent B', 1, 700, 0, 700, false, false)`,
        [B.id, invB.rows[0].id, fxB.unitId],
      );

      await runAsUser(client, A.users.admin, async () => {
        expect(await summary(client, 2031, fxB.propertyId)).toEqual(twelveZeroRows());
        expect((await summary(client, 2031, null))[1]).toEqual({
          month: 2,
          count: 1,
          total: 400,
          paid: 100,
          outstanding: 300,
          overdue: 1,
        });
        expect((await summary(client, 2031, fxA.propertyId))[1]).toEqual({
          month: 2,
          count: 1,
          total: 400,
          paid: 100,
          outstanding: 300,
          overdue: 1,
        });
      });

      await runAsUser(client, B.users.admin, async () => {
        expect(await summary(client, 2031, fxA.propertyId)).toEqual(twelveZeroRows());
        expect((await summary(client, 2031, null))[1]).toEqual({
          month: 2,
          count: 1,
          total: 700,
          paid: 0,
          outstanding: 700,
          overdue: 0,
        });
        expect((await summary(client, 2031, fxB.propertyId))[1]).toEqual({
          month: 2,
          count: 1,
          total: 700,
          paid: 0,
          outstanding: 700,
          overdue: 0,
        });
      });
    });
  });

  test("missing company context fails with COMPANY_REQUIRED on both branches", async () => {
    await withRollback(async (client) => {
      const somePropertyId = randomUUID();

      await runAsCompanyService(client, null, async () => {
        for (const propId of [null, somePropertyId]) {
          await expectSqlError(
            client,
            () =>
              client.query(`select * from public.get_invoice_month_summary(2031, $1)`, [propId]),
            "42501",
            /^COMPANY_REQUIRED$/,
          );
        }
      });

      const orphanUserId = randomUUID();
      await client.query(
        `insert into auth.users (id, instance_id, aud, role, email)
         values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
        [orphanUserId, `orphan-${orphanUserId.slice(0, 8)}@example.test`],
      );
      await actAsCompanyUser(client, orphanUserId);
      for (const propId of [null, somePropertyId]) {
        await expectSqlError(
          client,
          () => client.query(`select * from public.get_invoice_month_summary(2031, $1)`, [propId]),
          "42501",
          /^COMPANY_REQUIRED$/,
        );
      }
    });
  });

  test("staff without invoices.read is refused on both branches", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const userId = randomUUID();
      await client.query(
        `insert into auth.users (id, instance_id, aud, role, email)
         values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
        [userId, `norole-${userId.slice(0, 8)}@example.test`],
      );
      await client.query(
        `insert into public.profiles (id, company_id, display_name, is_active)
         values ($1, $2, 'No Invoices Read', true)
         on conflict (id) do update set company_id = excluded.company_id, is_active = true`,
        [userId, A.id],
      );

      await runAsUser(client, userId, async () => {
        for (const propId of [null, randomUUID()]) {
          await expectSqlError(
            client,
            () =>
              client.query(`select * from public.get_invoice_month_summary(2031, $1)`, [propId]),
            "42501",
            /Permission denied/,
          );
        }
      });
    });
  });

  test("disabling invoices module denies even admin, and restoring access returns identical figures with no writes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const fx = await seedContract(client, {
        companyId: A.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      const inv = await client.query<{ id: string }>(
        `insert into public.invoices
           (company_id, tenant_id, contract_id, unit_id, period_year, period_month,
            issue_date, due_date, subtotal, total, paid, state, idempotency_key)
         values ($1, $2, $3, $4, 2031, 6, '2031-06-01', '2031-06-01', 250, 250, 50, 'overdue', $5)
         returning id`,
        [A.id, fx.tenantId, fx.contractId, fx.unitId, `mod-${randomUUID()}`],
      );
      await client.query(
        `insert into public.invoice_items
           (company_id, invoice_id, line, unit_id, description_ar, description_en,
            quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
         values ($1, $2, 1, $3, 'إيجار', 'Rent', 1, 250, 0, 250, false, false)`,
        [A.id, inv.rows[0].id, fx.unitId],
      );

      const countsBefore = await rowCountsForCompany(client, A.id);

      await client.query(
        `insert into public.company_modules (company_id, module_key, enabled)
         values ($1, 'invoices', false)
         on conflict (company_id, module_key) do update set enabled = false`,
        [A.id],
      );

      await runAsUser(client, A.users.admin, async () => {
        for (const propId of [null, fx.propertyId]) {
          await expectSqlError(
            client,
            () =>
              client.query(`select * from public.get_invoice_month_summary(2031, $1)`, [propId]),
            "42501",
            /Permission denied/,
          );
        }
      });

      await client.query(
        `update public.company_modules set enabled = true
          where company_id = $1 and module_key = 'invoices'`,
        [A.id],
      );

      let retriedNull: MonthRow[] = [];
      let retriedProp: MonthRow[] = [];
      await runAsUser(client, A.users.admin, async () => {
        retriedNull = await summary(client, 2031, null);
        retriedProp = await summary(client, 2031, fx.propertyId);
      });

      expect(retriedNull[5]).toEqual({
        month: 6,
        count: 1,
        total: 250,
        paid: 50,
        outstanding: 200,
        overdue: 1,
      });
      expect(retriedProp[5]).toEqual(retriedNull[5]);
      expect(await rowCountsForCompany(client, A.id)).toEqual(countsBefore);
    });
  });

  test("company_service succeeds with scoped figures while service_role fails closed without company context", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const fxA = await seedContract(client, {
        companyId: A.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      const fxB = await seedContract(client, {
        companyId: B.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      const invA = await client.query<{ id: string }>(
        `insert into public.invoices
           (company_id, tenant_id, contract_id, unit_id, period_year, period_month,
            issue_date, due_date, subtotal, total, paid, state, idempotency_key)
         values ($1, $2, $3, $4, 2031, 3, '2031-03-01', '2031-03-01', 600, 600, 200, 'due', $5)
         returning id`,
        [A.id, fxA.tenantId, fxA.contractId, fxA.unitId, `cs-${randomUUID()}`],
      );
      await client.query(
        `insert into public.invoice_items
           (company_id, invoice_id, line, unit_id, description_ar, description_en,
            quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
         values ($1, $2, 1, $3, 'إيجار', 'Rent', 1, 600, 0, 600, false, false)`,
        [A.id, invA.rows[0].id, fxA.unitId],
      );

      await runAsCompanyService(client, A.id, async () => {
        expect((await summary(client, 2031, null))[2]).toEqual({
          month: 3,
          count: 1,
          total: 600,
          paid: 200,
          outstanding: 400,
          overdue: 0,
        });
        expect((await summary(client, 2031, fxA.propertyId))[2]).toEqual({
          month: 3,
          count: 1,
          total: 600,
          paid: 200,
          outstanding: 400,
          overdue: 0,
        });
        expect(await summary(client, 2031, fxB.propertyId)).toEqual(twelveZeroRows());
      });

      // current_company_id() returns null for service_role (migrations 254/342), so both branches raise COMPANY_REQUIRED.
      await actAs(client, "service_role");
      for (const propId of [null, fxA.propertyId]) {
        await expectSqlError(
          client,
          () => client.query(`select * from public.get_invoice_month_summary(2031, $1)`, [propId]),
          "42501",
          /^COMPANY_REQUIRED$/,
        );
      }
    });
  });

  test("anonymous caller is refused and catalog grants, signature, volatility, search_path and security mode are intact", async () => {
    await withRollback(async (client) => {
      const fn = "public.get_invoice_month_summary(integer, uuid)";

      const { rows: privs } = await client.query<{
        anon: boolean;
        authenticated: boolean;
        company_service: boolean;
        service_role: boolean;
        public_exec: boolean;
      }>(
        `select has_function_privilege('anon', $1, 'execute') as anon,
                has_function_privilege('authenticated', $1, 'execute') as authenticated,
                has_function_privilege('company_service', $1, 'execute') as company_service,
                has_function_privilege('service_role', $1, 'execute') as service_role,
                exists (
                  select 1
                    from pg_proc p
                    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where p.oid = $1::regprocedure
                     and a.grantee = 0
                     and a.privilege_type = 'EXECUTE'
                ) as public_exec`,
        [fn],
      );
      expect(privs[0]).toEqual({
        anon: false,
        authenticated: true,
        company_service: true,
        service_role: true,
        public_exec: false,
      });

      const { rows: meta } = await client.query<{
        args: string;
        result: string;
        lang: string;
        volatile: string;
        secdef: boolean;
        config: string[] | null;
      }>(
        `select pg_get_function_identity_arguments(p.oid) as args,
                pg_get_function_result(p.oid) as result,
                l.lanname as lang,
                p.provolatile as volatile,
                p.prosecdef as secdef,
                p.proconfig as config
           from pg_proc p
           join pg_language l on l.oid = p.prolang
          where p.oid = $1::regprocedure`,
        [fn],
      );
      expect(meta[0]).toEqual({
        args: "p_year integer, p_property_id uuid",
        result:
          "TABLE(month integer, count bigint, total numeric, paid numeric, outstanding numeric, overdue bigint)",
        lang: "plpgsql",
        volatile: "s",
        secdef: true,
        config: ["search_path=public, pg_temp"],
      });

      await actAs(client, "anon");
      await expectSqlError(
        client,
        () => client.query(`select * from public.get_invoice_month_summary(2031, null)`),
        "42501",
        /permission denied/i,
      );
    });
  });
});
