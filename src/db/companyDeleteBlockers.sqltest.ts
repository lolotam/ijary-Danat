import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { seedTwoCompanies, setCompanyStatus } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import {
  actAs,
  actAsSuperuser,
  captureRaise,
  closePool,
  seedContract,
  setCompanyClaimContext,
  withRollback,
} from "@/db/testDb";

afterAll(closePool);

/** مفاتيح العدّادات التي تعيدها `company_delete_blockers`. */
type BlockerKey =
  | "contracts"
  | "invoices"
  | "concession_invoices"
  | "payments"
  | "payment_requests"
  | "expenses"
  | "salaries"
  | "renter_history";

/** صفوف الشركة الأساسية التي لا تمنع الحذف وحدها: عقار ووحدة ومستأجر. */
interface BaseRows {
  companyId: string;
  unitId: string;
  tenantId: string;
}

/** ما يحتاجه إدخال سجل مانع: الصفوف الأساسية، ومعها العقد حين يلزم. */
interface SeedContext extends BaseRows {
  contractId: string | null;
  contractTenantId: string | null;
}

/** صف أُدخل في الاختبار، ليُتحقق أنه بقي بعد رفض الحذف. */
interface InsertedRow {
  table: string;
  id: string;
  /** عمود المفتاح حين لا يكون `id`، كجدول الربط `concession_invoices`. */
  idColumn?: string;
}

/**
 * يُدخل عقاراً ووحدة ومستأجراً للشركة في سياقها، وهي صفوف لا تمنع الحذف.
 */
async function seedBaseRows(client: PoolClient, companyId: string): Promise<BaseRows> {
  const tag = randomUUID().slice(0, 8);
  await setCompanyClaimContext(client, companyId);
  const property = await client.query<{ id: string }>(
    `insert into public.properties (code, company_id, name_ar, name_en)
     values ($1, $2, $3, $4) returning id`,
    [`P-${tag}`, companyId, `عقار ${tag}`, `Property ${tag}`],
  );
  const unit = await client.query<{ id: string }>(
    `insert into public.units (company_id, code, property_id, name) values ($1, $2, $3, $4) returning id`,
    [companyId, `U-${tag}`, property.rows[0].id, `Unit ${tag}`],
  );
  const tenant = await client.query<{ id: string }>(
    `insert into public.tenants (code, company_id, name) values ($1, $2, $3) returning id`,
    [`T-${tag}`, companyId, `مستأجر ${tag}`],
  );
  return { companyId, unitId: unit.rows[0].id, tenantId: tenant.rows[0].id };
}

/**
 * يُدخل صفاً واحداً ويعيد معرّفه، داخل سياق الشركة الذي ضبطه الاختبار.
 */
async function insertReturningId(
  client: PoolClient,
  table: string,
  sql: string,
  params: unknown[],
): Promise<InsertedRow> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  return { table, id: rows[0].id };
}

/**
 * يُدخل فاتورة كهرباء مسودة لوحدة الشركة، بعداد وتعرفة وقراءة.
 */
async function insertDraftElectricityCharge(
  client: PoolClient,
  ctx: SeedContext,
): Promise<InsertedRow> {
  const tag = randomUUID().slice(0, 8);
  const tariff = await client.query<{ id: string }>(
    `insert into public.electricity_tariffs (company_id, code, name_ar, unit_price)
     values ($1, $2, $3, 0.1) returning id`,
    [ctx.companyId, `TR-${tag}`, `تعرفة ${tag}`],
  );
  const meter = await client.query<{ id: string }>(
    `insert into public.electricity_meters (company_id, unit_id, tariff_id) values ($1, $2, $3) returning id`,
    [ctx.companyId, ctx.unitId, tariff.rows[0].id],
  );
  const reading = await client.query<{ id: string }>(
    `insert into public.meter_readings (company_id, meter_id, reading, reading_date, period_year, period_month)
     values ($1, $2, 100, '2026-01-31', 2026, 1) returning id`,
    [ctx.companyId, meter.rows[0].id],
  );
  return insertReturningId(
    client,
    "electricity_charges",
    `insert into public.electricity_charges (company_id, meter_id, unit_id, reading_id, period_year, period_month)
     values ($1, $2, $3, $4, 2026, 1) returning id`,
    [ctx.companyId, meter.rows[0].id, ctx.unitId, reading.rows[0].id],
  );
}

/**
 * حالة سجل يمنع الحذف: نوعه، والعدّاد الذي يزيد به، وهل يحتاج عقداً، وكيف يُدخل.
 *
 * `setup` inserts the rows the blocker hangs on before the counters are first
 * read, so the `+1` check sees only the blocker row itself.
 */
interface BlockerCase {
  label: string;
  key: BlockerKey;
  needsContract: boolean;
  setup?: (client: PoolClient, ctx: SeedContext) => Promise<Record<string, string>>;
  insert: (
    client: PoolClient,
    ctx: SeedContext,
    prepared: Record<string, string>,
  ) => Promise<InsertedRow>;
}

/**
 * يُدخل فاتورة للعقد بمفتاح عشوائي ويعيد معرّفها.
 */
async function insertContractInvoice(client: PoolClient, ctx: SeedContext): Promise<InsertedRow> {
  return insertReturningId(
    client,
    "invoices",
    `insert into public.invoices
       (company_id, contract_id, tenant_id, period_year, period_month, issue_date, due_date, idempotency_key)
     values ($1, $2, $3, 2031, 1, '2031-01-01', '2031-01-05', $4) returning id`,
    [ctx.companyId, ctx.contractId, ctx.contractTenantId, randomUUID()],
  );
}

/**
 * كل نوع سجل يعدّه `company_delete_blockers`، ما عدا العقد الذي يغطيه companyDelete.sqltest.ts.
 *
 * An invoice and an insurance payment need a contract, which blocks on its
 * own; for those the `+1` on their own counter is what proves the row itself
 * is counted, not only that the company was refused.
 */
const BLOCKER_CASES: BlockerCase[] = [
  {
    label: "an invoice",
    key: "invoices",
    needsContract: true,
    insert: (client, ctx) => insertContractInvoice(client, ctx),
  },
  {
    label: "a concession invoice link",
    key: "concession_invoices",
    needsContract: true,
    setup: async (client, ctx) => {
      const invoice = await insertContractInvoice(client, ctx);
      const concession = await client.query<{ id: string }>(
        `insert into public.concessions (company_id, contract_id, type, free_months, start_date, end_date)
         values ($1, $2, 'free_months', 1, '2026-01-01', '2026-01-31') returning id`,
        [ctx.companyId, ctx.contractId],
      );
      return { invoiceId: invoice.id, concessionId: concession.rows[0].id };
    },
    insert: async (client, ctx, prepared) => {
      await client.query(
        `insert into public.concession_invoices (company_id, concession_id, invoice_id)
         values ($1, $2, $3)`,
        [ctx.companyId, prepared.concessionId, prepared.invoiceId],
      );
      return { table: "concession_invoices", id: prepared.invoiceId, idColumn: "invoice_id" };
    },
  },
  {
    label: "a finalized electricity charge",
    key: "invoices",
    needsContract: false,
    insert: async (client, ctx) => {
      const charge = await insertDraftElectricityCharge(client, ctx);
      await client.query(`update public.electricity_charges set status = 'issued' where id = $1`, [
        charge.id,
      ]);
      return charge;
    },
  },
  {
    label: "a payment",
    key: "payments",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "payments",
        `insert into public.payments (company_id, tenant_id, method, amount, payment_date)
         values ($1, $2, 'cash', 10, current_date) returning id`,
        [ctx.companyId, ctx.tenantId],
      ),
  },
  {
    label: "a partial payment",
    key: "payments",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "partial_payments",
        `insert into public.partial_payments (company_id, tenant_id, amount) values ($1, $2, 10) returning id`,
        [ctx.companyId, ctx.tenantId],
      ),
  },
  {
    label: "a deposit",
    key: "payments",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "deposits",
        `insert into public.deposits (company_id, deposit_date, bank_name, amount)
         values ($1, current_date, 'NBK', 10) returning id`,
        [ctx.companyId],
      ),
  },
  {
    label: "an insurance payment",
    key: "payments",
    needsContract: true,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "insurance_payments",
        `insert into public.insurance_payments (company_id, contract_id, tenant_id, amount)
         values ($1, $2, $3, 10) returning id`,
        [ctx.companyId, ctx.contractId, ctx.contractTenantId],
      ),
  },
  {
    label: "a refund",
    key: "payments",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "refunds",
        `insert into public.refunds (company_id, tenant_id, amount) values ($1, $2, 10) returning id`,
        [ctx.companyId, ctx.tenantId],
      ),
  },
  {
    label: "a payment request",
    key: "payment_requests",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "payment_requests",
        `insert into public.payment_requests (company_id, tenant_id, amount, requested_invoice_ids)
         values ($1, $2, 10, array[$3::uuid]) returning id`,
        [ctx.companyId, ctx.tenantId, randomUUID()],
      ),
  },
  {
    label: "a renter document",
    key: "renter_history",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "tenant_documents",
        `insert into public.tenant_documents (company_id, tenant_id, type, storage_path)
         values ($1, $2, 'civil_id', $3) returning id`,
        [ctx.companyId, ctx.tenantId, `companies/${ctx.companyId}/civil-id.pdf`],
      ),
  },
  {
    label: "a renter message",
    key: "renter_history",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "tenant_messages",
        `insert into public.tenant_messages (company_id, tenant_id, body) values ($1, $2, 'hello') returning id`,
        [ctx.companyId, ctx.tenantId],
      ),
  },
  {
    label: "an expense",
    key: "expenses",
    needsContract: false,
    insert: (client, ctx) =>
      insertReturningId(
        client,
        "expenses",
        `insert into public.expenses (company_id, amount) values ($1, 10) returning id`,
        [ctx.companyId],
      ),
  },
  {
    label: "a salary",
    key: "salaries",
    needsContract: false,
    insert: async (client, ctx) => {
      const employee = await client.query<{ id: string }>(
        `insert into public.employees (company_id, name) values ($1, 'موظف') returning id`,
        [ctx.companyId],
      );
      return insertReturningId(
        client,
        "salaries",
        `insert into public.salaries (company_id, employee_id, year, month, amount)
         values ($1, $2, 2026, 1, 100) returning id`,
        [ctx.companyId, employee.rows[0].id],
      );
    },
  },
];

/**
 * يقرأ عدّادات ما يمنع حذف الشركة كما تحسبها قاعدة البيانات.
 */
async function readBlockers(
  client: PoolClient,
  companyId: string,
): Promise<Record<BlockerKey, number>> {
  const { rows } = await client.query<{ blockers: Record<BlockerKey, number> }>(
    `select public.company_delete_blockers($1) as blockers`,
    [companyId],
  );
  return rows[0].blockers;
}

/**
 * يجهّز شركة نشطة بصفوفها الأساسية، ومعها عقد حين تطلبه الحالة.
 *
 * Rows are written while the company is active: a suspended company has no
 * company context, so the defaults and guards of those tables refuse them.
 */
async function seedCompany(client: PoolClient, needsContract: boolean) {
  const { A } = await seedTwoCompanies(client);
  const base = await seedBaseRows(client, A.id);
  const contract = needsContract
    ? await seedContract(client, {
        companyId: A.id,
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      })
    : null;
  const ctx: SeedContext = {
    ...base,
    contractId: contract?.contractId ?? null,
    contractTenantId: contract?.tenantId ?? null,
  };
  return { company: A, ctx };
}

/**
 * يوقف الشركة كما يفعل سوبر الأدمن ثم يبدأ حذفها ويكمله، ويعيد رسالة الرفض إن وُجدت.
 *
 * The company claims are cleared first: the suspension columns are platform
 * columns, refused to a company session. A company with records is refused
 * by the begin function, before any mark is set.
 */
async function suspendAndDelete(
  client: PoolClient,
  company: { id: string; nameAr: string },
): Promise<string | null> {
  await client.query(`select set_config('request.jwt.claims', '', true)`);
  await setCompanyStatus(client, company.id, "suspended");
  const actorId = await seedPlatformAdmin(client);
  const message = await captureRaise(client, async () => {
    await actAs(client, "service_role");
    const args = [company.id, company.nameAr, actorId];
    await client.query(`select public.platform_begin_company_deletion($1, $2, $3)`, args);
    await client.query(
      `select public.platform_delete_empty_company($1, $2, $3,
         (select deletion_attempt_at from public.companies where id = $1))`,
      args,
    );
  });
  await actAsSuperuser(client);
  return message;
}

/**
 * يقرأ الاسم العربي للشركة كما خزّنه الـ fixture.
 */
async function nameAr(client: PoolClient, companyId: string): Promise<string> {
  const { rows } = await client.query<{ name_ar: string }>(
    `select name_ar from public.companies where id = $1`,
    [companyId],
  );
  return rows[0].name_ar;
}

describe("company_delete_blockers and the deletion it guards (migrations 346, 347)", () => {
  test.each(BLOCKER_CASES)("$label counts under $key and refuses the delete", async (blocker) => {
    await withRollback(async (client) => {
      const { company, ctx } = await seedCompany(client, blocker.needsContract);
      const prepared = blocker.setup ? await blocker.setup(client, ctx) : {};
      const before = await readBlockers(client, company.id);

      const row = await blocker.insert(client, ctx, prepared);

      const after = await readBlockers(client, company.id);
      expect(after).toEqual({ ...before, [blocker.key]: before[blocker.key] + 1 });

      const message = await suspendAndDelete(client, {
        id: company.id,
        nameAr: await nameAr(client, company.id),
      });
      expect(message).toContain("COMPANY_NOT_EMPTY");
      const { rows } = await client.query(
        `select 1 from public.${row.table} where ${row.idColumn ?? "id"} = $1`,
        [row.id],
      );
      expect(rows).toHaveLength(1);
      const { rows: kept } = await client.query(`select 1 from public.companies where id = $1`, [
        company.id,
      ]);
      expect(kept).toHaveLength(1);
    });
  });

  test("a draft electricity charge does not block, and is purged with the company", async () => {
    await withRollback(async (client) => {
      const { company, ctx } = await seedCompany(client, false);
      const before = await readBlockers(client, company.id);

      const charge = await insertDraftElectricityCharge(client, ctx);

      expect(await readBlockers(client, company.id)).toEqual(before);
      const message = await suspendAndDelete(client, {
        id: company.id,
        nameAr: await nameAr(client, company.id),
      });
      expect(message).toBeNull();
      const { rows } = await client.query(
        `select 1 from public.electricity_charges where id = $1`,
        [charge.id],
      );
      expect(rows).toHaveLength(0);
    });
  });
});
