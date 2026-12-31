import type { PoolClient } from "pg";
import { afterAll, expect, test } from "vitest";

import { runAsCompanyService } from "@/db/isolation/twoCompanies";
import { captureRaiseError, closePool, seedContract, withRollback } from "@/db/testDb";

afterAll(closePool);

const contractDates = { startDate: "2026-01-01", endDate: "2026-12-31" };

/**
 * يسجل كل مزامنة لوحدة حتى عندما تكون حالتها صحيحة ولا يصدر UPDATE.
 * يمرر الاستدعاء إلى الدالة الأصلية بلا تغيير، ويستعيد rollback الاسم والصلاحيات.
 */
async function recordUnitSyncs(client: PoolClient): Promise<void> {
  await client.query(`
    create temporary table batch_unit_status_calls (unit_id uuid not null) on commit drop;

    alter function public.sync_unit_status_for(uuid) rename to batch_unit_status_original_sync;

    -- يبقى منطق المزامنة الأصلي مسؤولًا عن الحالة وعن سياق الشركة.
    create function public.sync_unit_status_for(_unit uuid)
    returns public.unit_status
    language plpgsql
    as $probe$
    begin
      insert into pg_temp.batch_unit_status_calls (unit_id) values (_unit);
      return public.batch_unit_status_original_sync(_unit);
    end;
    $probe$;
    revoke execute on function public.sync_unit_status_for(uuid)
      from public, anon, authenticated, company_service, service_role;
  `);
}

/** يعيد الحالات بترتيب الوحدات المطلوبة؛ غياب صف يظهر بدل اعتباره حالة شاغرة. */
async function statuses(client: PoolClient, ...unitIds: string[]): Promise<string[]> {
  const { rows } = await client.query<{ status: string }>(
    `select u.status
       from unnest($1::uuid[]) with ordinality as requested(id, position)
       join public.units u on u.id = requested.id
      order by requested.position`,
    [unitIds],
  );
  return rows.map(({ status }) => status);
}

/** يكشف تكرار مزامنة الوحدة في SC006 دون الاعتماد على زمن التنفيذ أو اسم المشغّل. */
test("one contract_units INSERT syncs each distinct unit once and leaves the other company alone", async () => {
  await withRollback(async (client) => {
    await recordUnitSyncs(client);
    const active = await seedContract(client, contractDates);
    const inactive = await seedContract(client, {
      ...contractDates,
      companyId: active.companyId,
      state: "terminated",
    });
    const { rows: units } = await client.query<{ id: string }>(
      `insert into public.units (company_id, property_id, code, name)
       values ($1, $2::uuid, 'batch-shared', 'Shared'),
              ($1, $2::uuid, 'batch-inactive', 'Inactive only')
       returning id`,
      [active.companyId, active.propertyId],
    );
    const [{ id: sharedUnit }, { id: inactiveOnlyUnit }] = units;
    const other = await seedContract(client, contractDates);
    expect(await statuses(client, sharedUnit, inactiveOnlyUnit, other.unitId)).toEqual([
      "vacant",
      "vacant",
      "occupied",
    ]);
    await client.query(`truncate pg_temp.batch_unit_status_calls`);

    await runAsCompanyService(client, active.companyId, async () => {
      // يسمح العقد المنتهي بتكرار الوحدة في الدفعة دون حجزها مرتين.
      const inserted = await client.query(
        `insert into public.contract_units
           (company_id, contract_id, unit_id, monthly_amount, line_order)
         values ($1, $2, $4, 400, 2), ($1, $3, $4, 400, 2), ($1, $3, $5, 400, 3)`,
        [active.companyId, active.contractId, inactive.contractId, sharedUnit, inactiveOnlyUnit],
      );
      expect(inserted.rowCount).toBe(3);
    });

    const { rows: calls } = await client.query<{ unit_id: string; calls: number }>(`
      select unit_id, count(*)::int as calls
        from pg_temp.batch_unit_status_calls
       group by unit_id
       order by unit_id
    `);
    expect(calls).toEqual(
      [sharedUnit, inactiveOnlyUnit].sort().map((unit_id) => ({ unit_id, calls: 1 })),
    );
    expect(await statuses(client, sharedUnit, inactiveOnlyUnit, other.unitId)).toEqual([
      "occupied",
      "vacant",
      "occupied",
    ]);

    await runAsCompanyService(client, active.companyId, async () => {
      const denied = await captureRaiseError(client, () =>
        client.query(
          `insert into public.contract_units
             (company_id, contract_id, unit_id, monthly_amount, line_order)
           values ($1, $2, $3, 400, 2)`,
          [other.companyId, other.contractId, other.unitId],
        ),
      );
      expect(denied).toMatchObject({ code: "42501" });
    });
  });
});

/** يكشف إسقاط مزامنة طرفي النقل أو آخر ارتباط نشط عند فصل مسار INSERT عن UPDATE وDELETE. */
test("moving and deleting an active link refreshes the affected unit statuses", async () => {
  await withRollback(async (client) => {
    const active = await seedContract(client, contractDates);
    const inactive = await seedContract(client, {
      ...contractDates,
      companyId: active.companyId,
      state: "terminated",
    });

    await runAsCompanyService(client, active.companyId, async () => {
      expect(await statuses(client, active.unitId, inactive.unitId)).toEqual([
        "occupied",
        "vacant",
      ]);

      const moved = await client.query(
        `update public.contract_units set unit_id = $1 where contract_id = $2 and unit_id = $3`,
        [inactive.unitId, active.contractId, active.unitId],
      );
      expect(moved.rowCount).toBe(1);
      expect(await statuses(client, active.unitId, inactive.unitId)).toEqual([
        "vacant",
        "occupied",
      ]);

      const removed = await client.query(
        `delete from public.contract_units where contract_id = $1 and unit_id = $2`,
        [active.contractId, inactive.unitId],
      );
      expect(removed.rowCount).toBe(1);
      expect(await statuses(client, inactive.unitId)).toEqual(["vacant"]);
    });
  });
});
