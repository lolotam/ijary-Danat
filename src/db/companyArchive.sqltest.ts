import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/** حالة الشركة وأعمدة الإيقاف والأرشفة كما تقرؤها الاختبارات. */
interface LifecycleRow {
  status: string;
  suspended_reason: string | null;
  suspended_by: string | null;
  archived_at: Date | null;
  archived_by: string | null;
}

/**
 * يقرأ أعمدة دورة حياة الشركة.
 */
async function lifecycleRow(client: PoolClient, companyId: string): Promise<LifecycleRow> {
  const { rows } = await client.query<LifecycleRow>(
    `select status, suspended_reason, suspended_by, archived_at, archived_by
       from public.companies where id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يقرأ صفوف تدقيق المنصة لشركة وإجراء، بالفاعل ولقطتي قبل وبعد.
 */
async function auditRows(client: PoolClient, companyId: string, action: string) {
  const { rows } = await client.query<{
    actor_id: string | null;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }>(
    `select actor_id, before, after from public.platform_audit_log
      where company_id = $1 and action = $2`,
    [companyId, action],
  );
  return rows;
}

/**
 * يؤرشف شركة بدور `service_role` كما يفعل خادم المنصة، ويعيد ما أعادته الدالة.
 *
 * The caller restores the identity with `actAsSuperuser` (see
 * companyDelete.sqltest.ts for why it is not reset here).
 */
async function archiveAsPlatform(
  client: PoolClient,
  companyId: string,
  reason: string,
  actorId: string | null,
): Promise<Record<string, unknown>> {
  await actAs(client, "service_role");
  const { rows } = await client.query<{ result: Record<string, unknown> }>(
    `select public.platform_archive_company($1, $2, $3) as result`,
    [companyId, reason, actorId],
  );
  return rows[0].result;
}

/**
 * يستعيد شركة بدور `service_role` كما يفعل خادم المنصة، ويعيد ما أعادته الدالة.
 */
async function restoreAsPlatform(
  client: PoolClient,
  companyId: string,
  actorId: string | null,
): Promise<Record<string, unknown>> {
  await actAs(client, "service_role");
  const { rows } = await client.query<{ result: Record<string, unknown> }>(
    `select public.platform_restore_company($1, $2) as result`,
    [companyId, actorId],
  );
  return rows[0].result;
}

describe("platform_archive_company and platform_restore_company (migration 346)", () => {
  test("archive suspends and archives the company with one audit row naming the actor", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);

      const result = await archiveAsPlatform(client, A.id, " انتهى التعاقد ", actorId);
      await actAsSuperuser(client);

      expect(result).toMatchObject({ company_id: A.id, status: "suspended" });
      expect(result.archived_at).not.toBeNull();
      expect(await lifecycleRow(client, A.id)).toMatchObject({
        status: "suspended",
        suspended_reason: "انتهى التعاقد",
        suspended_by: actorId,
        archived_by: actorId,
      });
      const audit = await auditRows(client, A.id, "company.archive");
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_id).toBe(actorId);
      expect(audit[0].before).toMatchObject({ status: "active", archived_at: null });
      expect(audit[0].after).toMatchObject({ status: "suspended" });
    });
  });

  test("archiving an archived company changes nothing and audits nothing", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      await archiveAsPlatform(client, A.id, "first", actorId);
      await actAsSuperuser(client);
      const first = await lifecycleRow(client, A.id);

      await archiveAsPlatform(client, A.id, "second", actorId);
      await actAsSuperuser(client);

      expect(await lifecycleRow(client, A.id)).toEqual(first);
      expect(await auditRows(client, A.id, "company.archive")).toHaveLength(1);
    });
  });

  test("restore reactivates an archived company with one audit row naming the actor", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      await archiveAsPlatform(client, A.id, "سبب", actorId);

      const result = await restoreAsPlatform(client, A.id, actorId);
      await actAsSuperuser(client);

      expect(result).toEqual({ company_id: A.id, status: "active", archived_at: null });
      expect(await lifecycleRow(client, A.id)).toEqual({
        status: "active",
        suspended_reason: null,
        suspended_by: null,
        archived_at: null,
        archived_by: null,
      });
      const audit = await auditRows(client, A.id, "company.restore");
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_id).toBe(actorId);
      expect(audit[0].after).toMatchObject({ status: "active", archived_at: null });
    });
  });

  test("restoring a company that is not archived changes nothing and audits nothing", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);

      const result = await restoreAsPlatform(client, A.id, actorId);
      await actAsSuperuser(client);

      expect(result).toEqual({ company_id: A.id, status: "active", archived_at: null });
      expect(await auditRows(client, A.id, "company.restore")).toHaveLength(0);
    });
  });

  test.each([
    ["a blank reason", "   "],
    ["a reason over 500 characters", "x".repeat(501)],
  ])("archive refuses %s and leaves the company active", async (_label, reason) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);

      const message = await captureRaise(client, () =>
        archiveAsPlatform(client, A.id, reason, actorId),
      );
      await actAsSuperuser(client);

      expect(message).toContain("ARCHIVE_REASON_INVALID");
      expect((await lifecycleRow(client, A.id)).status).toBe("active");
    });
  });

  test("archive and restore refuse an unknown company", async () => {
    await withRollback(async (client) => {
      const actorId = await seedPlatformAdmin(client);
      const unknown = "00000000-0000-4000-8000-000000000001";

      const archived = await captureRaise(client, () =>
        archiveAsPlatform(client, unknown, "سبب", actorId),
      );
      const restored = await captureRaise(client, () =>
        restoreAsPlatform(client, unknown, actorId),
      );
      await actAsSuperuser(client);

      expect(archived).toContain("COMPANY_NOT_FOUND");
      expect(restored).toContain("COMPANY_NOT_FOUND");
    });
  });

  test.each(["platform_archive_company(uuid, text, uuid)", "platform_restore_company(uuid, uuid)"])(
    "only service_role can execute %s",
    async (signature) => {
      await withRollback(async (client) => {
        const { rows } = await client.query<{ role: string; allowed: boolean }>(
          `select r as role, has_function_privilege(r, $1, 'execute') as allowed
             from unnest(array['anon', 'authenticated', 'company_service', 'service_role']) r`,
          [`public.${signature}`],
        );
        expect(Object.fromEntries(rows.map((row) => [row.role, row.allowed]))).toEqual({
          anon: false,
          authenticated: false,
          company_service: false,
          service_role: true,
        });
      });
    },
  );
});

describe("the lifecycle functions require an active platform admin actor (migration 346)", () => {
  /** طرق استدعاء دوال دورة الحياة الثلاث على شركة موقوفة. */
  const OPERATIONS = {
    archive: (client: PoolClient, companyId: string, actorId: string | null) =>
      archiveAsPlatform(client, companyId, "سبب", actorId),
    restore: (client: PoolClient, companyId: string, actorId: string | null) =>
      restoreAsPlatform(client, companyId, actorId),
    delete: async (client: PoolClient, companyId: string, actorId: string | null) => {
      await actAs(client, "service_role");
      await client.query(
        `select public.platform_delete_empty_company($1, (select name_ar from public.companies where id = $1), $2, now())`,
        [companyId, actorId],
      );
    },
  } as const;

  /** الفاعلون المرفوضون: لا أحد، ومستخدم شركة، ومشرف منصة معطَّل. */
  const ACTORS = ["no actor", "a company user", "an inactive platform admin"] as const;

  const CASES = (Object.keys(OPERATIONS) as Array<keyof typeof OPERATIONS>).flatMap((operation) =>
    ACTORS.map((actor) => [operation, actor] as const),
  );

  test.each(CASES)("%s refuses %s and changes nothing", async (operation, actor) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = {
        "no actor": null,
        "a company user": A.users.admin.id,
        "an inactive platform admin": await seedPlatformAdmin(client, { isActive: false }),
      }[actor];
      const before = await lifecycleRow(client, A.id);

      const message = await captureRaise(client, () =>
        OPERATIONS[operation](client, A.id, actorId),
      );
      await actAsSuperuser(client);

      expect(message).toContain("PLATFORM_ACTOR_REQUIRED");
      expect(await lifecycleRow(client, A.id)).toEqual(before);
      const { rows } = await client.query(
        `select 1 from public.platform_audit_log where company_id = $1`,
        [A.id],
      );
      expect(rows).toHaveLength(0);
    });
  });
});

/**
 * يبدأ حذف شركة موقوفة باسمها العربي بدور `service_role`، كما يفعل خادم المنصة.
 */
async function beginDeletionAsPlatform(
  client: PoolClient,
  companyId: string,
  actorId: string,
): Promise<void> {
  const { rows } = await client.query<{ name_ar: string }>(
    `select name_ar from public.companies where id = $1`,
    [companyId],
  );
  await actAs(client, "service_role");
  await client.query(`select public.platform_begin_company_deletion($1, $2, $3)`, [
    companyId,
    rows[0].name_ar,
    actorId,
  ]);
  await actAsSuperuser(client);
}

describe("a company whose deletion has started (migration 347)", () => {
  test.each(["archive", "restore"] as const)(
    "%s refuses it and leaves the company as it was",
    async (operation) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
        const actorId = await seedPlatformAdmin(client);
        if (operation === "restore") {
          await archiveAsPlatform(client, A.id, "closing", actorId);
          await actAsSuperuser(client);
        }
        await beginDeletionAsPlatform(client, A.id, actorId);
        const before = await lifecycleRow(client, A.id);

        const message = await captureRaise(client, () =>
          operation === "archive"
            ? archiveAsPlatform(client, A.id, "closing again", actorId)
            : restoreAsPlatform(client, A.id, actorId),
        );
        await actAsSuperuser(client);

        expect(message).toContain("COMPANY_DELETION_IN_PROGRESS");
        expect(await lifecycleRow(client, A.id)).toEqual(before);
        expect(await auditRows(client, A.id, `company.${operation}`)).toHaveLength(0);
      });
    },
  );

  test("it cannot be activated, even by a direct status update", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client, { statusA: "suspended" });
      const actorId = await seedPlatformAdmin(client);
      await beginDeletionAsPlatform(client, A.id, actorId);

      const message = await captureRaise(client, () =>
        client.query(
          `update public.companies
              set status = 'active', suspended_reason = null, suspended_at = null, suspended_by = null
            where id = $1`,
          [A.id],
        ),
      );

      expect(message).toContain("companies_deletion_requires_suspended");
      expect((await lifecycleRow(client, A.id)).status).toBe("suspended");
    });
  });

  test("company staff cannot set the deletion mark", async () => {
    await withRollback(async (client) => {
      // Active: staff of a suspended company see no row at all, so the guard
      // would never be reached.
      const { A } = await seedTwoCompanies(client);
      const message = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () =>
          client.query(`update public.companies set deletion_started_at = now() where id = $1`, [
            A.id,
          ]),
        ),
      );
      expect(message).toContain("PLATFORM_COLUMNS_READ_ONLY");
    });
  });
});

describe("tg_guard_company_slug after migration 347", () => {
  test("still refuses a reserved slug for a new company", async () => {
    await withRollback(async (client) => {
      await client.query(
        `insert into public.reserved_slugs (slug) values ('held-slug') on conflict do nothing`,
      );
      const message = await captureRaise(client, () =>
        client.query(
          `insert into public.companies (name_ar, name_en, slug) values ('محجوز', 'Held', 'held-slug')`,
        ),
      );
      expect(message).toContain("SLUG_RESERVED");
    });
  });
});
