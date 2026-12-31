import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, expect, test } from "vitest";

import { actAsCompanyService } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, closePool, getPool, seedContract } from "@/db/testDb";
import {
  replayPaymentEvents,
  type ReplayEvent,
  type ReplayPayment,
} from "@/jobs/handlers/paymentEventBatch.replay.testkit";

import { paymentEventBatch } from "./paymentEventBatch.fixture";

afterAll(closePool);

const fixtureTables = [
  "audit_logs",
  "platform_audit_log",
  "notifications",
  "job_requests",
  "payment_allocations",
  "receipts",
  "payments",
  "invoice_items",
  "invoices",
  "contract_units",
  "contracts",
  "units",
  "properties",
  "tenants",
  "company_counters",
] as const;

/** يحذف صفوف الشركة الاصطناعية فقط، ويُبقي فحص المفاتيح الأجنبية مفعّلًا عند حذف الشركة. */
async function removeCommittedFixture(client: PoolClient, companyId: string) {
  await client.query("begin");
  try {
    await actAsSuperuser(client);
    const company = await client.query(
      "select id from public.companies where id = $1 and name_en = $2 for update",
      [companyId, `SC-005 ${companyId}`],
    );
    expect(company.rowCount).toBe(1);

    // تمنع المعاملة المحلية مشغلات الحذف من توليد آثار جديدة أثناء تنظيف الصفوف الاصطناعية.
    await client.query("set local session_replication_role = replica");
    for (const table of fixtureTables) {
      await client.query(`delete from public.${table} where company_id = $1`, [companyId]);
    }
    await client.query("set local session_replication_role = origin");

    const scopedTables = await client.query<{ table_name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as table_name
         from pg_catalog.pg_class c
         join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         join pg_catalog.pg_attribute a on a.attrelid = c.oid
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and a.attname = 'company_id' and a.attnum > 0 and not a.attisdropped`,
    );
    for (const { table_name } of scopedTables.rows) {
      const { rows } = await client.query<{ remaining: boolean }>(
        `select exists (select 1 from ${table_name} where company_id = $1) as remaining`,
        [companyId],
      );
      expect(rows[0].remaining, `SC-005 fixture rows remain in ${table_name}`).toBe(false);
    }

    const deleted = await client.query("delete from public.companies where id = $1", [companyId]);
    expect(deleted.rowCount).toBe(1);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

/** يرفض العناوين المخصصة، ويحصر الالتزام والتنظيف في قاعدة SQL المحلية ذات بصمة التهيئة. */
async function withCommittedFixture(
  run: (
    writer: PoolClient,
    reader: PoolClient,
    companyId: string,
    commit: () => Promise<void>,
  ) => Promise<void>,
) {
  if (process.env.TEST_DB_URL !== undefined || !/^\d+$/.test(process.env.TEST_DB_PORT ?? "54329")) {
    throw new Error(
      "SC-005 requires the local SQL test database provisioned by scripts/test-db.sh",
    );
  }
  const pool = getPool();
  const marker = await pool.query<{ provisioned: boolean }>(
    `select current_database() = 'postgres' and exists (
       select 1 from _sqltest.state where key = 'fingerprint' and value ~ '^[0-9a-f]{64}$'
     ) as provisioned`,
  );
  expect(marker.rows[0].provisioned).toBe(true);

  const companyId = randomUUID();
  let testError: unknown = null;
  let cleanupError: unknown = null;
  const writer = await pool.connect();
  try {
    const reader = await pool.connect();
    let committed = false;
    try {
      /** يفعّل التنظيف فقط إذا أكد PostgreSQL التثبيت، لا إذا أنهى معاملة فاشلة بالتراجع. */
      async function commit() {
        const result = await writer.query("commit");
        expect(result.command).toBe("COMMIT");
        committed = true;
      }

      await writer.query("begin");
      await run(writer, reader, companyId, commit);
    } catch (error) {
      testError = error;
    } finally {
      try {
        if (committed) await removeCommittedFixture(reader, companyId);
        else await writer.query("rollback");
      } catch (error) {
        cleanupError = error;
      } finally {
        reader.release();
      }
    }
  } finally {
    writer.release();
  }
  if (testError !== null && cleanupError !== null) {
    throw new AggregateError([testError, cleanupError], "SC-005 and fixture cleanup failed");
  }
  if (testError !== null) throw testError;
  if (cleanupError !== null) throw cleanupError;
}

/** ينشئ فاتورتين مشتركتين لتصل إعادة التخصيص إلى صندوق الأحداث دون رفض تخصيص مكرر للفاتورة نفسها. */
async function seedBatch(client: PoolClient, companyId: string) {
  await client.query(
    "insert into public.companies (id, name_ar, name_en) values ($1, 'شركة اختبار', $2)",
    [companyId, `SC-005 ${companyId}`],
  );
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
  const { rows } = await client.query<ReplayEvent & { dedupe_key: string; status: string }>(
    `select id, company_id, payload, dedupe_key, status from public.job_requests
      where company_id = $1 and kind = 'payment.succeeded'
        and ($2::text is null or payload->>'paymentId' = $2)
      order by payload->>'paymentId'`,
    [companyId, paymentId ?? null],
  );
  return rows;
}

test("SC-005: committed events visible to another connection produce one email per retained payment", async () => {
  await withCommittedFixture(async (writer, reader, companyId, commit) => {
    const [writerSession, readerSession] = await Promise.all([
      writer.query<{ pid: number }>("select pg_backend_pid() as pid"),
      reader.query<{ pid: number }>("select pg_backend_pid() as pid"),
    ]);
    expect(readerSession.rows[0].pid).not.toBe(writerSession.rows[0].pid);
    const { tenantId, unitId, invoiceIds } = await seedBatch(writer, companyId);
    const [firstInvoice, secondInvoice] = invoiceIds;
    await actAsCompanyService(writer, companyId);

    /** يعزل إخفاق المحاولة عن بقية الدفعات من دون إخفاء أثر الحدث قبل التراجع. */
    async function attempt(paymentId: string, injectFailure: boolean) {
      await writer.query("savepoint payment_attempt");
      await writer.query(
        `insert into public.payments (
           id, company_id, code, tenant_id, unit_id, method, amount, payment_date, status
         ) values ($1, $2, 'SC005-' || $1::uuid::text, $3, $4, 'cash', 2, current_date, 'confirmed')`,
        [paymentId, companyId, tenantId, unitId],
      );
      await allocate(writer, paymentId, firstInvoice, 1);
      if (injectFailure) {
        expect(await paymentEvents(writer, companyId, paymentId)).toHaveLength(1);
        await expect(allocate(writer, paymentId, secondInvoice, 2)).rejects.toThrow(
          "Allocations exceed the remaining payment amount",
        );
        await writer.query("rollback to savepoint payment_attempt");
        expect(await paymentEvents(writer, companyId, paymentId)).toHaveLength(0);
      } else {
        await allocate(writer, paymentId, secondInvoice, 1);
      }
      await writer.query("release savepoint payment_attempt");
    }

    for (const { paymentId, undo, retry } of paymentEventBatch) {
      if (undo || retry) await attempt(paymentId, true);
      if (!undo) await attempt(paymentId, false);
    }

    expect(await paymentEvents(reader, companyId)).toHaveLength(0);
    await commit();

    const keptIds = paymentEventBatch.filter(({ undo }) => !undo).map(({ paymentId }) => paymentId);
    const payments = await reader.query<ReplayPayment>(
      `select id, company_id, tenant_id, status, amount::float8 as amount, currency, method,
              code, payment_date::text as payment_date, reference
         from public.payments where company_id = $1 order by id`,
      [companyId],
    );
    expect(payments.rows.map(({ id }) => id)).toEqual(keptIds);

    const allocations = await reader.query<{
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

    const events = await paymentEvents(reader, companyId);
    expect(events.map(({ id: _id, ...event }) => event)).toEqual(
      keptIds.map((paymentId) => ({
        company_id: companyId,
        payload: { paymentId },
        dedupe_key: `payment.succeeded:${paymentId}`,
        status: "pending",
      })),
    );
    const retryIds = new Set(
      paymentEventBatch.filter(({ retry }) => retry).map(({ paymentId }) => paymentId),
    );
    const delivery = await replayPaymentEvents(payments.rows, events, retryIds);
    console.info("SC-005 committed payment events", {
      simulated: paymentEventBatch.length,
      rolledBackAttempts: paymentEventBatch.filter(({ undo, retry }) => undo || retry).length,
      events: events.length,
      eventsForUndone: events.length - keptIds.length,
      ...delivery,
    });
  });
}, 120_000);
