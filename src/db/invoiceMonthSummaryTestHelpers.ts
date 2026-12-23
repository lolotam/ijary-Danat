import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { expect } from "vitest";

export interface MonthRow {
  month: number;
  count: number;
  total: number;
  paid: number;
  outstanding: number;
  overdue: number;
}

/**
 * يحوّل القيم الرقمية الراجعة من Postgres إلى أرقام JavaScript للمقارنة المستقلة.
 */
export function num(value: unknown): number {
  return Number(value ?? 0);
}

/**
 * يحوّل صفوف Postgres الخام إلى صفوف شهرية رقمية بالأعمدة الستة.
 */
export function mapMonthRows(rows: Array<Record<string, unknown>>): MonthRow[] {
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
 * يستدعي ملخّص الشهور لسنة وعقار محدّد ويعيد الأعمدة الستة مرتّبة من يناير إلى ديسمبر.
 */
export async function summary(
  client: PoolClient,
  year: number,
  propertyId: string | null,
): Promise<MonthRow[]> {
  const { rows } = await client.query(`select * from public.get_invoice_month_summary($1, $2)`, [
    year,
    propertyId,
  ]);
  return mapMonthRows(rows);
}

/**
 * يبني صفاً متوقعاً لشهر واحد بجميع الأعمدة الستة لتجنّب تكرار القيم الصفرية.
 */
export function zeroRow(month: number): MonthRow {
  return { month, count: 0, total: 0, paid: 0, outstanding: 0, overdue: 0 };
}

/**
 * يتأكّد من أن النتائج الاثني عشر تحتوي على الصفوف المتوقعة بالضبط لجميع الأشهر 1–12.
 */
export function expectMonths(
  actual: MonthRow[],
  overrides: Record<number, Omit<MonthRow, "month">>,
): void {
  const expected = Array.from({ length: 12 }, (_, index) => {
    const month = index + 1;
    const override = overrides[month];
    return override ? { month, ...override } : zeroRow(month);
  });
  expect(actual).toEqual(expected);
}

/**
 * يضيف وحدة جديدة إلى عقار قائم داخل الشركة نفسها لاختبار تجميع الوحدات المتعددة تحت عقار واحد.
 */
export async function addUnitToProperty(
  client: PoolClient,
  companyId: string,
  propertyId: string,
  suffix: string,
): Promise<string> {
  const tag = `${suffix}-${randomUUID().slice(0, 6)}`;
  const unit = await client.query<{ id: string }>(
    `insert into public.units (company_id, code, property_id, name)
     values ($1, $2, $3, $4) returning id`,
    [companyId, `U-${tag}`, propertyId, `Unit ${tag}`],
  );
  return unit.rows[0].id;
}

/**
 * ينشئ عقاراً ووحدة مرتبطة به داخل الشركة الحالية لإسناد بنود الفواتير إليه.
 */
export async function seedPropertyWithUnit(
  client: PoolClient,
  companyId: string,
  suffix: string,
): Promise<{ propertyId: string; unitId: string }> {
  const tag = `${suffix}-${randomUUID().slice(0, 6)}`;
  const prop = await client.query<{ id: string }>(
    `insert into public.properties (code, company_id, name_ar, name_en)
     values ($1, $2, $3, $4) returning id`,
    [`P-${tag}`, companyId, `عقار ${tag}`, `Property ${tag}`],
  );
  const propertyId = prop.rows[0].id;
  const unitId = await addUnitToProperty(client, companyId, propertyId, suffix);
  return { propertyId, unitId };
}

/**
 * ينشئ فاتورة بمبالغ ترويسة وحالة صريحة لاختبار قواعد التوزيع والتقريب بدقة.
 *
 * `invoices.balance` is generated as `total - paid`, so callers pass only
 * `total` and `paid` and let Postgres compute the stored balance.
 */
export async function insertInvoice(
  client: PoolClient,
  params: {
    companyId: string;
    tenantId: string;
    contractId: string;
    unitId: string | null;
    year: number;
    month: number;
    total: number;
    paid: number;
    state: "due" | "paid" | "overdue" | "partially_paid" | "cancelled" | "waived";
  },
): Promise<string> {
  const day = String(params.month).padStart(2, "0");
  const { rows } = await client.query<{ id: string }>(
    `insert into public.invoices
       (company_id, tenant_id, contract_id, unit_id, period_year, period_month,
        issue_date, due_date, subtotal, discount, total, paid, state, idempotency_key)
     values ($1, $2, $3, $4, $5, $6,
             $7::date, $7::date, $8, 0, $8, $9, $10::public.invoice_states, $11)
     returning id`,
    [
      params.companyId,
      params.tenantId,
      params.contractId,
      params.unitId,
      params.year,
      params.month,
      `${params.year}-${day}-01`,
      params.total,
      params.paid,
      params.state,
      `edges-${randomUUID()}`,
    ],
  );
  return rows[0].id;
}

/**
 * يدرج بند فاتورة حقيقي بالقيم والأعلام المطلوبة (إيجار، امتياز، رسم إضافي، أو بدون وحدة).
 */
export async function insertItem(
  client: PoolClient,
  params: {
    companyId: string;
    invoiceId: string;
    line: number;
    unitId: string | null;
    amount: number;
    isConcession?: boolean;
    isExtraCharge?: boolean;
  },
): Promise<void> {
  await client.query(
    `insert into public.invoice_items
       (company_id, invoice_id, line, unit_id, description_ar, description_en,
        quantity, unit_price, discount_percent, amount, is_concession, is_extra_charge)
     values ($1, $2, $3, $4, $5, $6, 1, $7, 0, $7, $8, $9)`,
    [
      params.companyId,
      params.invoiceId,
      params.line,
      params.unitId,
      `بند ${params.line}`,
      `Line ${params.line}`,
      params.amount,
      params.isConcession ?? false,
      params.isExtraCharge ?? false,
    ],
  );
}
