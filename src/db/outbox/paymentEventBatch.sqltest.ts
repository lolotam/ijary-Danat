import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, expect, test } from "vitest";

import { actAsCompanyService } from "@/db/isolation/twoCompanies";
import { closePool, seedContract, withRollback } from "@/db/testDb";

import { paymentEventBatch } from "./paymentEventBatch.fixture";

afterAll(closePool);

/** ينشئ فاتورتين مشتركتين لتصل إعادة التخصيص إلى صندوق الأحداث دون رفض تخصيص مكرر للفاتورة نفسها. */
async function seedBatch(client: PoolClient) {
  const company = await client.query<{ id: string }>(
    `insert into public.companies (name_ar, name_en) values ('شركة اختبار', $1) returning id`,
    [`SC-005 ${randomUUID()}`],
  );
  const companyId = company.rows[0].id;
  const contract = await seedContract(client, {
    companyId,
    startDate: "2026-01-01",
    endDate: "2026-12-31",
  });
  const invoices = await client.query<{ id: string }>(
    `insert into public.invoices (
       company_id, contract_id, tenant_id, unit_id, code, period_year, period_month,
       issue_date, due_date, subtotal, discount, total, paid, state, idempotency_key
     ) select $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'SC005-' || month, 2026, month,
              date '2026-01-01', date '2026-01-05', 1000, 0, 1000, 0,
              'due'::public.invoice_states, 'SC005-' || month
         from (values (1), (2)) as periods(month)
       returning id`,
    [companyId, contract.contractId, contract.tenantId, contract.unitId],
  );
  return { ...contract, companyId, invoiceIds: invoices.rows.map(({ id }) => id).sort() };
}

/** يستدعي مسار التخصيص الفعلي الذي يكتب الحدث مع حركة المال. */
async function allocate(client: PoolClient, paymentId: string, invoiceId: string, amount: number) {
  await client.query("select public.apply_payment_allocation($1::uuid, $2::jsonb)", [
    paymentId,
    JSON.stringify([{ invoice_id: invoiceId, amount }]),
  ]);
}

/** يحصر قراءة الأحداث في شركة الاختبار؛ يُستخدم المرشح الإضافي قبل التراجع مباشرة. */
async function paymentEvents(client: PoolClient, companyId: string, paymentId?: string) {
  const { rows } = await client.query<{ payload: unknown; dedupe_key: string; status: string }>(
    `select payload, dedupe_key, status from public.job_requests
      where company_id = $1 and kind = 'payment.succeeded'
        and ($2::text is null or payload->>'paymentId' = $2)
      order by payload->>'paymentId'`,
    [companyId, paymentId ?? null],
  );
  return rows;
}

test("SC-005: each retained payment has one outbox event and rolled-back payments have none", async () => {
  await withRollback(async (client) => {
    const { companyId, tenantId, unitId, invoiceIds } = await seedBatch(client);
    const [firstInvoice, secondInvoice] = invoiceIds;
    await actAsCompanyService(client, companyId);

    /** تبقي المعاملة الخارجية مفتوحة للتنظيف بينما يمكن إلغاء محاولة دفع واحدة. */
    async function attempt(paymentId: string, injectFailure: boolean) {
      await client.query("savepoint payment_attempt");
      await client.query(
        `insert into public.payments (
           id, company_id, code, tenant_id, unit_id, method, amount, payment_date, status
         ) values ($1, $2, 'SC005-' || $1::uuid::text, $3, $4, 'cash', 2, current_date, 'confirmed')`,
        [paymentId, companyId, tenantId, unitId],
      );
      await allocate(client, paymentId, firstInvoice, 1);
      if (injectFailure) {
        expect(await paymentEvents(client, companyId, paymentId)).toHaveLength(1);
        await expect(allocate(client, paymentId, secondInvoice, 2)).rejects.toThrow(
          "Allocations exceed the remaining payment amount",
        );
        await client.query("rollback to savepoint payment_attempt");
        expect(await paymentEvents(client, companyId, paymentId)).toHaveLength(0);
      } else {
        await allocate(client, paymentId, secondInvoice, 1);
      }
      await client.query("release savepoint payment_attempt");
    }

    for (const { paymentId, undo, retry } of paymentEventBatch) {
      if (undo || retry) await attempt(paymentId, true);
      if (!undo) await attempt(paymentId, false);
    }

    const keptIds = paymentEventBatch.filter(({ undo }) => !undo).map(({ paymentId }) => paymentId);
    const payments = await client.query<{ id: string }>(
      "select id from public.payments where company_id = $1 order by id",
      [companyId],
    );
    expect(payments.rows.map(({ id }) => id)).toEqual(keptIds);

    const allocations = await client.query<{
      payment_id: string;
      invoice_id: string;
      amount: number;
    }>(
      `select payment_id, invoice_id, amount::float8 as amount from public.payment_allocations
        where company_id = $1 order by payment_id, invoice_id`,
      [companyId],
    );
    expect(allocations.rows).toEqual(
      keptIds.flatMap((paymentId) =>
        invoiceIds.map((invoiceId) => ({
          payment_id: paymentId,
          invoice_id: invoiceId,
          amount: 1,
        })),
      ),
    );

    const events = await paymentEvents(client, companyId);
    expect(events).toEqual(
      keptIds.map((paymentId) => ({
        payload: { paymentId },
        dedupe_key: `payment.succeeded:${paymentId}`,
        status: "pending",
      })),
    );
    console.info("SC-005 SQL", {
      simulated: paymentEventBatch.length,
      rolledBackAttempts: paymentEventBatch.filter(({ undo, retry }) => undo || retry).length,
      retried: paymentEventBatch.filter(({ retry }) => retry).length,
      kept: payments.rowCount,
      events: events.length,
      eventsForUndone: events.length - keptIds.length,
    });
  });
}, 120_000);
