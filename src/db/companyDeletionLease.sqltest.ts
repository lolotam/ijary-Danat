import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";
import {
  COMPANY_DELETION_CLEANUP_BUDGET_MS,
  COMPANY_DELETION_LEASE_MINUTES,
} from "@/platform/companyDeletionLease";

afterAll(closePool);

/** حالة علامة الحذف وعقد المحاولة على صف الشركة. */
interface DeletionRow {
  deletion_started_at: string | null;
  attempt_is_now: boolean | null;
}

/**
 * يقرأ علامة الحذف، وهل عقد المحاولة يبدأ من وقت المعاملة الحالية.
 */
async function deletionRow(client: PoolClient, companyId: string): Promise<DeletionRow> {
  const { rows } = await client.query<DeletionRow>(
    `select deletion_started_at, deletion_attempt_at = now() as attempt_is_now
       from public.companies where id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يجعل آخر محاولة حذف أقدم من العقد، كأن المحاولة توقفت منذ زمن.
 */
async function ageAttempt(client: PoolClient, companyId: string): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `update public.companies
        set deletion_attempt_at = now() - public.company_deletion_attempt_lease() - interval '1 minute'
      where id = $1`,
    [companyId],
  );
}

/**
 * يعدّ سطور التدقيق لفعل معيّن على شركة.
 */
async function auditCount(client: PoolClient, companyId: string, action: string): Promise<number> {
  await actAsSuperuser(client);
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from public.platform_audit_log where company_id = $1 and action = $2`,
    [companyId, action],
  );
  return rows[0].n;
}

/**
 * يبدأ حذف شركة موقوفة فارغة باسمها العربي بدور `service_role`، ويعيد المشرف المنفّذ.
 */
async function beginDeletion(client: PoolClient, companyId: string): Promise<string> {
  const actorId = await seedPlatformAdmin(client);
  await actAs(client, "service_role");
  await client.query(
    `select public.platform_begin_company_deletion(
       $1, (select name_ar from public.companies where id = $1), $2)`,
    [companyId, actorId],
  );
  await actAsSuperuser(client);
  return actorId;
}

/**
 * يلغي حذف شركة بدور `service_role`؛ المستدعي يعيد الهوية بعد أي رفض.
 */
async function cancelDeletion(client: PoolClient, companyId: string, actorId: string) {
  await actAs(client, "service_role");
  await client.query(`select public.platform_cancel_company_deletion($1, $2)`, [
    companyId,
    actorId,
  ]);
}

/**
 * يحذف الشركة بدور `service_role` بوقت محاولة يحدده الاختبار؛ المستدعي يعيد الهوية.
 */
async function deleteWithAttempt(
  client: PoolClient,
  companyId: string,
  actorId: string,
  attemptSql: string,
) {
  await actAs(client, "service_role");
  await client.query(
    `select public.platform_delete_empty_company(
       $1, (select name_ar from public.companies where id = $1), $2, ${attemptSql})`,
    [companyId, actorId],
  );
}

describe("the deletion attempt lease (migration 347)", () => {
  test("the database lease is the server's, and outlasts the server's cleanup budget", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ minutes: number }>(
        `select extract(epoch from public.company_deletion_attempt_lease())::int / 60 as minutes`,
      );
      expect(rows[0].minutes).toBe(COMPANY_DELETION_LEASE_MINUTES);
      expect(COMPANY_DELETION_CLEANUP_BUDGET_MS).toBeLessThan(
        COMPANY_DELETION_LEASE_MINUTES * 60 * 1000,
      );
    });
  });

  test("begin stamps the attempt, and a retry renews it without a second audit row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      await beginDeletion(client, A.id);
      expect((await deletionRow(client, A.id)).attempt_is_now).toBe(true);

      await ageAttempt(client, A.id);
      expect((await deletionRow(client, A.id)).attempt_is_now).toBe(false);
      await beginDeletion(client, A.id);

      expect((await deletionRow(client, A.id)).attempt_is_now).toBe(true);
      expect(await auditCount(client, A.id, "company.delete_started")).toBe(1);
    });
  });

  test("cancel is refused as busy while the latest attempt is inside its lease", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = await beginDeletion(client, A.id);

      const message = await captureRaise(client, () => cancelDeletion(client, A.id, actorId));
      await actAsSuperuser(client);

      expect(message).toContain("COMPANY_DELETION_BUSY");
      expect((await deletionRow(client, A.id)).deletion_started_at).not.toBeNull();
      expect(await auditCount(client, A.id, "company.delete_cancelled")).toBe(0);
    });
  });

  test("cancel clears the marker and the lease once the attempt is past its lease", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = await beginDeletion(client, A.id);
      await ageAttempt(client, A.id);

      await cancelDeletion(client, A.id, actorId);
      await actAsSuperuser(client);

      expect(await deletionRow(client, A.id)).toEqual({
        deletion_started_at: null,
        attempt_is_now: null,
      });
      expect(await auditCount(client, A.id, "company.delete_cancelled")).toBe(1);
    });
  });

  test.each([
    ["missing", "null"],
    ["past its lease", "now() - public.company_deletion_attempt_lease()"],
    ["newer than the latest attempt", "now() + interval '1 second'"],
  ])("the final delete refuses an attempt time %s and keeps the company", async (_label, sql) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = await beginDeletion(client, A.id);

      const message = await captureRaise(client, () =>
        deleteWithAttempt(client, A.id, actorId, sql),
      );
      await actAsSuperuser(client);

      expect(message).toContain("COMPANY_DELETION_ATTEMPT_EXPIRED");
      const { rows } = await client.query(`select 1 from public.companies where id = $1`, [A.id]);
      expect(rows).toHaveLength(1);
    });
  });

  test("an attempt time without a deletion marker is refused by the table", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const message = await captureRaise(client, () =>
        client.query(`update public.companies set deletion_attempt_at = now() where id = $1`, [
          A.id,
        ]),
      );
      expect(message).toContain("companies_deletion_attempt_matches_marker");
    });
  });
});

describe("the company identity lock during a deletion (migration 346)", () => {
  test.each([
    ["the platform", "service_role"],
    ["a migration", null],
  ] as const)(
    "%s cannot change name_ar, name_en or slug while the marker is set",
    async (_l, role) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
        await beginDeletion(client, A.id);

        for (const change of [
          `name_ar = name_ar || ' x'`,
          `name_en = coalesce(name_en, '') || ' x'`,
          `slug = slug || 'x'`,
        ]) {
          const message = await captureRaise(client, async () => {
            if (role) await actAs(client, role);
            await client.query(`update public.companies set ${change} where id = $1`, [A.id]);
          });
          await actAsSuperuser(client);
          expect(message).toContain("COMPANY_DELETION_IN_PROGRESS");
        }
      });
    },
  );

  test("contact details stay editable, and the names unlock after a cancel", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = await beginDeletion(client, A.id);
      await client.query(`update public.companies set phone = '51234567' where id = $1`, [A.id]);

      await ageAttempt(client, A.id);
      await cancelDeletion(client, A.id, actorId);
      await actAsSuperuser(client);
      await client.query(`update public.companies set name_en = 'Renamed' where id = $1`, [A.id]);

      const { rows } = await client.query<{ phone: string; name_en: string }>(
        `select phone, name_en from public.companies where id = $1`,
        [A.id],
      );
      expect(rows[0]).toEqual({ phone: "51234567", name_en: "Renamed" });
    });
  });
});
