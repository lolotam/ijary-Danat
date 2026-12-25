/**
 * اختبارات SQL لدالة `public.unit_payments(p_unit_id uuid)` والفهرسين الجزئيين (Spec 003 PR C · T302).
 *
 * تغطي الربط المباشر والربط عبر التخصيصات وبنود الفاتورة المجمّعة، وإزالة التكرار
 * مع حفظ المبلغ الكامل، وجميع الحالات (بما فيها المعكوسة والمعلّقة)، وعزل الشركتين
 * والسياق المفقود وبوابات الأقسام (`payments` و`invoices`) والترتيب الحتمي
 * وخصائص الكتالوج والصلاحيات والفهارس الجزئية.
 */
import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  actAs,
  actAsSuperuser,
  captureRaiseError,
  closePool,
  seedContract,
  setCompanyClaimContext,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

interface PaymentRow {
  id: string;
  amount: string;
  status: string;
  unit_id: string | null;
  created_at: Date;
}

/**
 * يضبط حالة تفعيل قسم من `company_modules` بصلاحية المالك لعزل اختبارات البوابات.
 */
async function setCompanyModule(
  client: PoolClient,
  companyId: string,
  moduleKey: "payments" | "invoices",
  enabled: boolean,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.company_modules (company_id, module_key, enabled)
     values ($1, $2, $3)
     on conflict (company_id, module_key)
     do update set enabled = excluded.enabled`,
    [companyId, moduleKey, enabled],
  );
}

/**
 * يُنشئ فاتورة مجمّعة أو مفردة مع بنود اختيارية لتجربة الربط عبر `invoice_items`.
 */
async function seedInvoice(
  client: PoolClient,
  params: {
    companyId: string;
    tenantId: string;
    contractId: string;
    unitId: string | null;
    total: number;
    periodMonth?: number;
    itemUnitIds?: Array<{ unitId: string; amount: number }>;
  },
): Promise<string> {
  await setCompanyClaimContext(client, params.companyId);
  const tag = randomUUID().slice(0, 8);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.invoices
       (code, company_id, tenant_id, contract_id, unit_id, period_year, period_month,
        issue_date, due_date, subtotal, discount, total, paid, state, idempotency_key)
     values ($1, $2, $3, $4, $5, 2026, $6,
             '2026-01-01'::date, '2026-01-05'::date, $7, 0, $7, 0, 'due'::public.invoice_states, $8)
     returning id`,
    [
      `INV-UH-${tag}`,
      params.companyId,
      params.tenantId,
      params.contractId,
      params.unitId,
      params.periodMonth ?? 1,
      params.total,
      `uh-inv-${tag}`,
    ],
  );
  const invoiceId = rows[0].id;

  const items = params.itemUnitIds ?? [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    await client.query(
      `insert into public.invoice_items
         (company_id, invoice_id, line, unit_id, description_ar, description_en,
          quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
       values ($1, $2, $3, $4, 'بند إيجار', 'Rent line', 1, $5, 0, $5, false, false)`,
      [params.companyId, invoiceId, index + 1, item.unitId, item.amount],
    );
  }
  return invoiceId;
}

/**
 * يُنشئ سجل دفعة لشركة ومستأجر محددين مع تحكم صريح بالوحدة والحالة ووقت الإنشاء.
 */
async function seedPayment(
  client: PoolClient,
  params: {
    companyId: string;
    tenantId: string;
    unitId: string | null;
    amount: number;
    status?: "pending" | "confirmed" | "reversed";
    createdAt?: string;
    allocations?: Array<{ invoiceId: string; amount: number }>;
  },
): Promise<string> {
  await setCompanyClaimContext(client, params.companyId);
  const tag = randomUUID().slice(0, 8);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.payments
       (code, company_id, tenant_id, unit_id, method, amount, currency,
        payment_date, status, created_at)
     values ($1, $2, $3, $4, 'cash', $5, 'KWD',
             '2026-01-10'::date, $6::text, coalesce($7::timestamptz, now()))
     returning id`,
    [
      `PAY-UH-${tag}`,
      params.companyId,
      params.tenantId,
      params.unitId,
      params.amount,
      params.status ?? "confirmed",
      params.createdAt ?? null,
    ],
  );
  const paymentId = rows[0].id;

  for (const alloc of params.allocations ?? []) {
    await client.query(
      `insert into public.payment_allocations (company_id, payment_id, invoice_id, amount)
       values ($1, $2, $3, $4)`,
      [params.companyId, paymentId, alloc.invoiceId, alloc.amount],
    );
  }
  return paymentId;
}

/**
 * يستدعي `public.unit_payments(p_unit_id)` بنفس الترتيب الحتمي المستخدم في الواجهة.
 */
async function fetchUnitPayments(
  client: PoolClient,
  unitId: string | null,
): Promise<{ rows: PaymentRow[]; totalCount: number }> {
  const { rows } = await client.query<PaymentRow>(
    `select id, amount::text, status::text, unit_id, created_at
       from public.unit_payments($1::uuid)
      order by created_at desc, id desc`,
    [unitId],
  );
  const {
    rows: [{ cnt }],
  } = await client.query<{ cnt: number }>(
    `select count(*)::int as cnt from public.unit_payments($1::uuid)`,
    [unitId],
  );
  return { rows, totalCount: cnt };
}

describe("public.unit_payments and partial indexes (Spec 003 PR C · T302)", () => {
  test("returns deduplicated union of direct and allocated matches at full amount with all statuses", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const fx = await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
        units: [{ monthlyAmount: 200 }, { monthlyAmount: 300 }],
      });
      const [unitU, unitV] = fx.unitIds;

      const consolidatedA = await seedInvoice(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        total: 500,
        periodMonth: 1,
        itemUnitIds: [
          { unitId: unitU, amount: 100 },
          { unitId: unitU, amount: 100 },
          { unitId: unitV, amount: 300 },
        ],
      });
      const consolidatedB = await seedInvoice(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        total: 400,
        periodMonth: 2,
        itemUnitIds: [
          { unitId: unitU, amount: 200 },
          { unitId: unitV, amount: 200 },
        ],
      });

      const directConfirmed = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: unitU,
        amount: 120,
        status: "confirmed",
      });
      const unallocatedAdvanceU = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: unitU,
        amount: 75,
        status: "pending",
      });
      const unrelatedAdvanceNull = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: null,
        amount: 99,
        status: "confirmed",
      });
      const reversedDirectU = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: unitU,
        amount: 60,
        status: "reversed",
      });
      const allocatedOnlyMultiLine = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: null,
        amount: 500,
        status: "confirmed",
        allocations: [{ invoiceId: consolidatedA, amount: 500 }],
      });
      const overlappingDirectAndMultiInvoice = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: unitU,
        amount: 900,
        status: "confirmed",
        allocations: [
          { invoiceId: consolidatedA, amount: 450 },
          { invoiceId: consolidatedB, amount: 450 },
        ],
      });

      const onU = await runAsUser(client, A.users.admin, () => fetchUnitPayments(client, unitU));
      const idsOnU = onU.rows.map((r) => r.id);
      expect(onU.totalCount).toBe(5);
      expect(new Set(idsOnU)).toEqual(
        new Set([
          directConfirmed,
          unallocatedAdvanceU,
          reversedDirectU,
          allocatedOnlyMultiLine,
          overlappingDirectAndMultiInvoice,
        ]),
      );
      expect(idsOnU).not.toContain(unrelatedAdvanceNull);
      expect(Number(onU.rows.find((r) => r.id === allocatedOnlyMultiLine)?.amount)).toBe(500);
      expect(Number(onU.rows.find((r) => r.id === overlappingDirectAndMultiInvoice)?.amount)).toBe(
        900,
      );
      expect(onU.rows.find((r) => r.id === unallocatedAdvanceU)?.status).toBe("pending");
      expect(onU.rows.find((r) => r.id === reversedDirectU)?.status).toBe("reversed");

      const onV = await runAsUser(client, A.users.admin, () => fetchUnitPayments(client, unitV));
      expect(onV.totalCount).toBe(2);
      expect(new Set(onV.rows.map((r) => r.id))).toEqual(
        new Set([allocatedOnlyMultiLine, overlappingDirectAndMultiInvoice]),
      );
      expect(Number(onV.rows.find((r) => r.id === allocatedOnlyMultiLine)?.amount)).toBe(500);
      expect(Number(onV.rows.find((r) => r.id === overlappingDirectAndMultiInvoice)?.amount)).toBe(
        900,
      );
    });
  });

  test("handles NULL unit ID, foreign company units, and missing company context safely", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const fxA = await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const fxB = await seedContract(client, {
        companyId: B.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const payA = await seedPayment(client, {
        companyId: A.id,
        tenantId: fxA.tenantId,
        unitId: fxA.unitId,
        amount: 200,
      });
      await seedPayment(client, {
        companyId: B.id,
        tenantId: fxB.tenantId,
        unitId: fxB.unitId,
        amount: 350,
      });

      const nullRes = await runAsUser(client, A.users.admin, () => fetchUnitPayments(client, null));
      expect(nullRes).toEqual({ rows: [], totalCount: 0 });

      const foreignAsA = await runAsUser(client, A.users.admin, () =>
        fetchUnitPayments(client, fxB.unitId),
      );
      expect(foreignAsA).toEqual({ rows: [], totalCount: 0 });

      const ownAsServiceA = await runAsCompanyService(client, A.id, () =>
        fetchUnitPayments(client, fxA.unitId),
      );
      expect(ownAsServiceA.rows.map((r) => r.id)).toEqual([payA]);

      const nullClaimService = await runAsCompanyService(client, null, () =>
        fetchUnitPayments(client, fxA.unitId),
      );
      expect(nullClaimService).toEqual({ rows: [], totalCount: 0 });

      await actAs(client, "authenticated", randomUUID());
      const orphanAuth = await fetchUnitPayments(client, fxA.unitId);
      expect(orphanAuth).toEqual({ rows: [], totalCount: 0 });
      await actAsSuperuser(client);
    });
  });

  test("respects module gates: payments off hides all; invoices off preserves direct matches (FR-C2)", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const fx = await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const inv = await seedInvoice(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        total: 400,
        itemUnitIds: [{ unitId: fx.unitId, amount: 400 }],
      });
      const directPay = await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: fx.unitId,
        amount: 150,
      });
      await seedPayment(client, {
        companyId: A.id,
        tenantId: fx.tenantId,
        unitId: null,
        amount: 400,
        allocations: [{ invoiceId: inv, amount: 400 }],
      });

      await setCompanyModule(client, A.id, "invoices", false);
      const withInvoicesOff = await runAsUser(client, A.users.admin, () =>
        fetchUnitPayments(client, fx.unitId),
      );
      expect(withInvoicesOff.totalCount).toBe(1);
      expect(withInvoicesOff.rows.map((r) => r.id)).toEqual([directPay]);

      await setCompanyModule(client, A.id, "invoices", true);
      await setCompanyModule(client, A.id, "payments", false);
      const withPaymentsOff = await runAsUser(client, A.users.admin, () =>
        fetchUnitPayments(client, fx.unitId),
      );
      expect(withPaymentsOff).toEqual({ rows: [], totalCount: 0 });
    });
  });

  test("orders deterministically by created_at DESC, id DESC across tied timestamps", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const fx = await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const tiedAt = "2026-05-01T12:00:00.000Z";
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        ids.push(
          await seedPayment(client, {
            companyId: A.id,
            tenantId: fx.tenantId,
            unitId: fx.unitId,
            amount: 10 + i,
            createdAt: tiedAt,
          }),
        );
      }

      const res = await runAsUser(client, A.users.admin, () =>
        fetchUnitPayments(client, fx.unitId),
      );
      const expected = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      expect(res.totalCount).toBe(4);
      expect(res.rows.map((r) => r.id)).toEqual(expected);
    });
  });

  test("matches required function attributes, privileges, and partial index definitions", async () => {
    await withRollback(async (client) => {
      const { rows: fnRows } = await client.query<{
        oid: string;
        prosecdef: boolean;
        provolatile: string;
        proconfig: string[] | null;
        anon_exec: boolean;
        auth_exec: boolean;
        company_service_exec: boolean;
        service_role_exec: boolean;
      }>(
        `select p.oid::text,
                p.prosecdef,
                p.provolatile::text,
                p.proconfig,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
                has_function_privilege('company_service', p.oid, 'EXECUTE') as company_service_exec,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_exec
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname = 'unit_payments'
            and pg_get_function_identity_arguments(p.oid) = 'p_unit_id uuid'`,
      );
      expect(fnRows).toHaveLength(1);
      const fn = fnRows[0];
      expect(fn.prosecdef).toBe(false);
      expect(fn.provolatile).toBe("s");
      expect(fn.proconfig).toContain("search_path=public, pg_temp");
      expect(fn.anon_exec).toBe(false);
      expect(fn.auth_exec).toBe(true);
      expect(fn.company_service_exec).toBe(true);
      expect(fn.service_role_exec).toBe(true);

      await actAs(client, "anon");
      const anonErr = (await captureRaiseError(client, () =>
        client.query(`select * from public.unit_payments(null::uuid)`),
      )) as { code?: string } | null;
      expect(anonErr?.code).toBe("42501");
      await actAsSuperuser(client);

      const { rows: indexes } = await client.query<{
        indexname: string;
        indexdef: string;
        indisvalid: boolean;
      }>(
        `select i.indexname, i.indexdef, ix.indisvalid
           from pg_indexes i
           join pg_class c on c.relname = i.indexname
           join pg_namespace n on n.oid = c.relnamespace and n.nspname = i.schemaname
           join pg_index ix on ix.indexrelid = c.oid
          where i.schemaname = 'public'
            and i.indexname in ('invoice_items_company_unit_invoice_idx', 'payments_company_unit_idx')
          order by i.indexname`,
      );
      expect(indexes).toHaveLength(2);
      const [itemsIdx, paymentsIdx] = indexes;
      expect(itemsIdx.indisvalid).toBe(true);
      expect(itemsIdx.indexdef).toMatch(/\(company_id,\s*unit_id,\s*invoice_id\)/i);
      expect(itemsIdx.indexdef).toMatch(/WHERE\s*\(unit_id IS NOT NULL\)/i);
      expect(paymentsIdx.indisvalid).toBe(true);
      expect(paymentsIdx.indexdef).toMatch(/\(company_id,\s*unit_id\)/i);
      expect(paymentsIdx.indexdef).toMatch(/WHERE\s*\(unit_id IS NOT NULL\)/i);
    });
  });
});
