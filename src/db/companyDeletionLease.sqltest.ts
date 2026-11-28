import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";
import {
  COMPANY_DELETION_CLEANUP_BUDGET_MS,
  COMPANY_DELETION_LEASE_MINUTES,
  COMPANY_DELETION_STALE_ATTEMPT_HOURS,
} from "@/platform/companyDeletionLease";

afterAll(closePool);

/** علامة الحذف ورمز المحاولة المفتوحة على صف الشركة، كنص. */
interface DeletionRow {
  deletion_started_at: string | null;
  deletion_attempt_at: string | null;
}

/** تعبير SQL يقرأ رمز المحاولة المفتوحة للشركة `$1`. */
const OPEN_ATTEMPT = "(select deletion_attempt_at from public.companies where id = $1)";

/**
 * يقرأ علامة الحذف ورمز المحاولة المفتوحة كنص، ليُقارن الرمز كما هو.
 */
async function deletionRow(client: PoolClient, companyId: string): Promise<DeletionRow> {
  await actAsSuperuser(client);
  const { rows } = await client.query<DeletionRow>(
    `select deletion_started_at::text, deletion_attempt_at::text
       from public.companies where id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يجعل المحاولة المفتوحة أقدم بالمدة المعطاة (تعبير SQL)، كأنها فُتحت منذ زمن.
 */
async function ageAttempt(client: PoolClient, companyId: string, ageSql: string): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `update public.companies set deletion_attempt_at = clock_timestamp() - (${ageSql}) where id = $1`,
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
 * يبدأ حذف شركة موقوفة فارغة باسمها العربي بدور `service_role`؛ المستدعي يعيد الهوية بعد أي رفض.
 */
async function beginDeletion(client: PoolClient, companyId: string, actorId: string) {
  await actAs(client, "service_role");
  await client.query(
    `select public.platform_begin_company_deletion(
       $1, (select name_ar from public.companies where id = $1), $2)`,
    [companyId, actorId],
  );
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
 * يغلق محاولة الحذف برمز يحدده الاختبار (تعبير SQL)، ويعيد هل أغلقها.
 */
async function endAttempt(
  client: PoolClient,
  companyId: string,
  attemptSql = OPEN_ATTEMPT,
): Promise<boolean> {
  await actAs(client, "service_role");
  const { rows } = await client.query<{ ended: boolean }>(
    `select public.platform_end_company_deletion_attempt($1, ${attemptSql}) as ended`,
    [companyId],
  );
  await actAsSuperuser(client);
  return rows[0].ended;
}

/**
 * يحذف الشركة بدور `service_role` برمز محاولة يحدده الاختبار (تعبير SQL)؛ المستدعي يعيد الهوية.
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

/**
 * يجهّز شركة موقوفة فارغة بدأ حذفها ومحاولتها مفتوحة، ويعيد معرّفها والمشرف المنفّذ.
 */
async function startedCompany(client: PoolClient): Promise<{ companyId: string; actorId: string }> {
  const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
  const actorId = await seedPlatformAdmin(client);
  await beginDeletion(client, A.id, actorId);
  await actAsSuperuser(client);
  return { companyId: A.id, actorId };
}

describe("deletion attempts (migration 347)", () => {
  test("the database durations are the server's, and the cleanup budget ends inside the lease", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ lease: number; stale: number }>(
        `select extract(epoch from public.company_deletion_attempt_lease())::int / 60 as lease,
                extract(epoch from public.company_deletion_stale_attempt())::int / 3600 as stale`,
      );
      expect(rows[0]).toEqual({
        lease: COMPANY_DELETION_LEASE_MINUTES,
        stale: COMPANY_DELETION_STALE_ATTEMPT_HOURS,
      });
      expect(COMPANY_DELETION_CLEANUP_BUDGET_MS).toBeLessThan(
        COMPANY_DELETION_LEASE_MINUTES * 60 * 1000,
      );
    });
  });

  test("a retry while an attempt is open is refused as busy, even past the lease", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      await ageAttempt(
        client,
        companyId,
        "public.company_deletion_attempt_lease() + interval '1 minute'",
      );

      const message = await captureRaise(client, () => beginDeletion(client, companyId, actorId));

      expect(message).toContain("COMPANY_DELETION_BUSY");
      expect(await auditCount(client, companyId, "company.delete_started")).toBe(1);
    });
  });

  test("a retry after the attempt ended opens a newer one, with no second audit row", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      const first = (await deletionRow(client, companyId)).deletion_attempt_at;

      expect(await endAttempt(client, companyId)).toBe(true);
      expect((await deletionRow(client, companyId)).deletion_attempt_at).toBeNull();
      await beginDeletion(client, companyId, actorId);
      await actAsSuperuser(client);

      const { rows } = await client.query<{ newer: boolean }>(
        `select deletion_attempt_at > $2::timestamptz as newer from public.companies where id = $1`,
        [companyId, first],
      );
      expect(rows[0].newer).toBe(true);
      expect(await auditCount(client, companyId, "company.delete_started")).toBe(1);
    });
  });

  test("a stale open attempt no longer blocks a retry", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      await ageAttempt(
        client,
        companyId,
        "public.company_deletion_stale_attempt() + interval '1 minute'",
      );

      await beginDeletion(client, companyId, actorId);
      await actAsSuperuser(client);

      const { rows } = await client.query<{ fresh: boolean }>(
        `select deletion_attempt_at > clock_timestamp() - interval '1 minute' as fresh
           from public.companies where id = $1`,
        [companyId],
      );
      expect(rows[0].fresh).toBe(true);
    });
  });

  test("cancel is refused as busy while an attempt is open, even past the 15-minute lease", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      await ageAttempt(
        client,
        companyId,
        "public.company_deletion_attempt_lease() + interval '1 minute'",
      );

      const message = await captureRaise(client, () => cancelDeletion(client, companyId, actorId));

      expect(message).toContain("COMPANY_DELETION_BUSY");
      expect((await deletionRow(client, companyId)).deletion_started_at).not.toBeNull();
      expect(await auditCount(client, companyId, "company.delete_cancelled")).toBe(0);
    });
  });

  test.each([
    ["after the server ended the attempt", "ended"],
    ["once the open attempt is stale", "stale"],
  ] as const)("cancel clears the marker %s", async (_label, how) => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      if (how === "ended") {
        await endAttempt(client, companyId);
      } else {
        await ageAttempt(
          client,
          companyId,
          "public.company_deletion_stale_attempt() + interval '1 minute'",
        );
      }

      await cancelDeletion(client, companyId, actorId);

      expect(await deletionRow(client, companyId)).toEqual({
        deletion_started_at: null,
        deletion_attempt_at: null,
      });
      expect(await auditCount(client, companyId, "company.delete_cancelled")).toBe(1);
    });
  });

  test("ending with a token that is not the open attempt changes nothing", async () => {
    await withRollback(async (client) => {
      const { companyId } = await startedCompany(client);
      const before = await deletionRow(client, companyId);

      const ended = await endAttempt(
        client,
        companyId,
        "(select deletion_attempt_at - interval '1 second' from public.companies where id = $1)",
      );

      expect(ended).toBe(false);
      expect(await deletionRow(client, companyId)).toEqual(before);
    });
  });

  test.each([
    ["missing", "null"],
    [
      "older than the open attempt",
      "(select deletion_attempt_at - interval '1 millisecond' from public.companies where id = $1)",
    ],
    [
      "newer than the open attempt",
      "(select deletion_attempt_at + interval '1 millisecond' from public.companies where id = $1)",
    ],
  ])("the final delete refuses a token %s and keeps the company", async (_label, sql) => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);

      const message = await captureRaise(client, () =>
        deleteWithAttempt(client, companyId, actorId, sql),
      );
      await actAsSuperuser(client);

      expect(message).toContain("COMPANY_DELETION_ATTEMPT_EXPIRED");
      const { rows } = await client.query(`select 1 from public.companies where id = $1`, [
        companyId,
      ]);
      expect(rows).toHaveLength(1);
    });
  });

  test("the final delete measures the lease by the clock, not by the transaction's start", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      // Inside the lease by `now()` (this transaction's start), past it by the
      // clock once the sleep is over.
      await ageAttempt(
        client,
        companyId,
        "public.company_deletion_attempt_lease() - interval '50 milliseconds'",
      );
      await client.query(`select pg_sleep(0.2)`);

      const message = await captureRaise(client, () =>
        deleteWithAttempt(client, companyId, actorId, OPEN_ATTEMPT),
      );
      await actAsSuperuser(client);

      expect(message).toContain("COMPANY_DELETION_ATTEMPT_EXPIRED");
    });
  });

  test("an attempt token without a deletion marker is refused by the table", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const message = await captureRaise(client, () =>
        client.query(`update public.companies set deletion_attempt_at = now() where id = $1`, [
          A.id,
        ]),
      );
      expect(message).toContain("companies_deletion_attempt_requires_marker");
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
        const { companyId } = await startedCompany(client);

        for (const change of [
          `name_ar = name_ar || ' x'`,
          `name_en = coalesce(name_en, '') || ' x'`,
          `slug = slug || 'x'`,
        ]) {
          const message = await captureRaise(client, async () => {
            if (role) await actAs(client, role);
            await client.query(`update public.companies set ${change} where id = $1`, [companyId]);
          });
          await actAsSuperuser(client);
          expect(message).toContain("COMPANY_DELETION_IN_PROGRESS");
        }
      });
    },
  );

  test("contact details stay editable, and the names unlock after a cancel", async () => {
    await withRollback(async (client) => {
      const { companyId, actorId } = await startedCompany(client);
      await client.query(`update public.companies set phone = '51234567' where id = $1`, [
        companyId,
      ]);

      await endAttempt(client, companyId);
      await cancelDeletion(client, companyId, actorId);
      await actAsSuperuser(client);
      await client.query(`update public.companies set name_en = 'Renamed' where id = $1`, [
        companyId,
      ]);

      const { rows } = await client.query<{ phone: string; name_en: string }>(
        `select phone, name_en from public.companies where id = $1`,
        [companyId],
      );
      expect(rows[0]).toEqual({ phone: "51234567", name_en: "Renamed" });
    });
  });
});
