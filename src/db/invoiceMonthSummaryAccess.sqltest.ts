import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import {
  expectMonths,
  insertInvoice,
  insertItem,
  mapMonthRows,
  type MonthRow,
  summary,
} from "@/db/invoiceMonthSummaryTestHelpers";
import {
  actAsCompanyUser,
  runAsCompanyService,
  runAsUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";
import {
  actAs,
  captureRaiseError,
  closePool,
  seedContract,
  setCompanyClaimContext,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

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

      await setCompanyClaimContext(client, A.id);
      const invA = await insertInvoice(client, {
        companyId: A.id,
        tenantId: fxA.tenantId,
        contractId: fxA.contractId,
        unitId: fxA.unitId,
        year: 2031,
        month: 2,
        total: 400,
        paid: 100,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: A.id,
        invoiceId: invA,
        line: 1,
        unitId: fxA.unitId,
        amount: 400,
      });

      await setCompanyClaimContext(client, B.id);
      const invB = await insertInvoice(client, {
        companyId: B.id,
        tenantId: fxB.tenantId,
        contractId: fxB.contractId,
        unitId: fxB.unitId,
        year: 2031,
        month: 2,
        total: 700,
        paid: 0,
        state: "due",
      });
      await insertItem(client, {
        companyId: B.id,
        invoiceId: invB,
        line: 1,
        unitId: fxB.unitId,
        amount: 700,
      });

      await runAsUser(client, A.users.admin, async () => {
        expectMonths(await summary(client, 2031, fxB.propertyId), {});
        expectMonths(await summary(client, 2031, null), {
          2: { count: 1, total: 400, paid: 100, outstanding: 300, overdue: 1 },
        });
        expectMonths(await summary(client, 2031, fxA.propertyId), {
          2: { count: 1, total: 400, paid: 100, outstanding: 300, overdue: 1 },
        });
      });

      await runAsUser(client, B.users.admin, async () => {
        expectMonths(await summary(client, 2031, fxA.propertyId), {});
        expectMonths(await summary(client, 2031, null), {
          2: { count: 1, total: 700, paid: 0, outstanding: 700, overdue: 0 },
        });
        expectMonths(await summary(client, 2031, fxB.propertyId), {
          2: { count: 1, total: 700, paid: 0, outstanding: 700, overdue: 0 },
        });
      });
    });
  });

  test("one-argument call uses default NULL property and matches the two-argument NULL call", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const fx = await seedContract(client, {
        companyId: A.id,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      await setCompanyClaimContext(client, A.id);
      const invoiceId = await insertInvoice(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: fx.unitId,
        year: 2031,
        month: 4,
        total: 320,
        paid: 120,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: A.id,
        invoiceId,
        line: 1,
        unitId: fx.unitId,
        amount: 320,
      });

      await runAsUser(client, A.users.admin, async () => {
        const twoArgNull = await summary(client, 2031, null);
        const { rows: oneArgRaw } = await client.query(
          `select * from public.get_invoice_month_summary($1)`,
          [2031],
        );
        const oneArg = mapMonthRows(oneArgRaw);
        expectMonths(twoArgNull, {
          4: { count: 1, total: 320, paid: 120, outstanding: 200, overdue: 1 },
        });
        expect(oneArg).toEqual(twoArgNull);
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
      await setCompanyClaimContext(client, A.id);
      const inv = await insertInvoice(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: fx.unitId,
        year: 2031,
        month: 6,
        total: 250,
        paid: 50,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: A.id,
        invoiceId: inv,
        line: 1,
        unitId: fx.unitId,
        amount: 250,
      });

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

      expectMonths(retriedNull, {
        6: { count: 1, total: 250, paid: 50, outstanding: 200, overdue: 1 },
      });
      expect(retriedProp).toEqual(retriedNull);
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
      await setCompanyClaimContext(client, A.id);
      const invA = await insertInvoice(client, {
        companyId: A.id,
        tenantId: fxA.tenantId,
        contractId: fxA.contractId,
        unitId: fxA.unitId,
        year: 2031,
        month: 3,
        total: 600,
        paid: 200,
        state: "due",
      });
      await insertItem(client, {
        companyId: A.id,
        invoiceId: invA,
        line: 1,
        unitId: fxA.unitId,
        amount: 600,
      });

      await runAsCompanyService(client, A.id, async () => {
        expectMonths(await summary(client, 2031, null), {
          3: { count: 1, total: 600, paid: 200, outstanding: 400, overdue: 0 },
        });
        expectMonths(await summary(client, 2031, fxA.propertyId), {
          3: { count: 1, total: 600, paid: 200, outstanding: 400, overdue: 0 },
        });
        expectMonths(await summary(client, 2031, fxB.propertyId), {});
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

  test("anonymous caller is refused and catalog grants, signature, default, volatility, search_path and security mode are intact", async () => {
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
        args_with_defaults: string;
        result: string;
        lang: string;
        volatile: string;
        secdef: boolean;
        config: string[] | null;
      }>(
        `select pg_get_function_identity_arguments(p.oid) as args,
                pg_get_function_arguments(p.oid) as args_with_defaults,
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
        args_with_defaults: "p_year integer, p_property_id uuid DEFAULT NULL::uuid",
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
