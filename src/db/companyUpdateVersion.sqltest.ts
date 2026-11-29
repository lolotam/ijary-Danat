import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { seedPlatformAdmin } from "@/db/platform/platformAdminFixture";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/** ما تقرؤه الاختبارات من صف الشركة: الاسم الإنجليزي ونسخة الصف. */
interface StoredCompany {
  name_en: string;
  version: string;
}

/**
 * يقرأ الاسم الإنجليزي للشركة ونسخة صفها كنص.
 */
async function storedCompany(client: PoolClient, companyId: string): Promise<StoredCompany> {
  const { rows } = await client.query<StoredCompany>(
    `select name_en, updated_at::text as version from public.companies where id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يعدّ صفوف تدقيق `company.update` لشركة.
 */
async function updateAudits(client: PoolClient, companyId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `select count(*)::int as count from public.platform_audit_log
      where company_id = $1 and action = 'company.update'`,
    [companyId],
  );
  return rows[0].count;
}

/**
 * يضع نسخة الصف في الماضي، فتمثّل صفاً قرأته الصفحة في طلب سابق، ويعيدها كنص.
 *
 * Inside one transaction `now()` does not move, so a save would otherwise
 * leave the version where it was. Replica mode skips `set_updated_at` for
 * this setup write only; the saves under test run with the trigger.
 */
async function loadedVersion(client: PoolClient, companyId: string): Promise<string> {
  await client.query("set local session_replication_role = replica");
  const { rows } = await client.query<{ version: string }>(
    `update public.companies set updated_at = now() - interval '1 minute'
      where id = $1 returning updated_at::text as version`,
    [companyId],
  );
  await client.query("set local session_replication_role = origin");
  return rows[0].version;
}

/**
 * يحفظ تعديلاً بدور `service_role` كما يفعل خادم المنصة.
 *
 * The caller restores the identity with `actAsSuperuser` (see
 * companyDelete.sqltest.ts for why it is not reset here).
 */
async function saveAsPlatform(
  client: PoolClient,
  args: { companyId: string; version: string; patch: Record<string, unknown>; actorId: string },
): Promise<void> {
  await actAs(client, "service_role");
  await client.query(`select public.platform_update_company($1, $2::timestamptz, $3::jsonb, $4)`, [
    args.companyId,
    args.version,
    JSON.stringify(args.patch),
    args.actorId,
  ]);
}

describe("platform_update_company (migration 346)", () => {
  test("lets only the first of two saves built on the same version change the row and audit it", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      const version = await loadedVersion(client, A.id);
      const save = (nameEn: string) =>
        saveAsPlatform(client, { companyId: A.id, version, patch: { name_en: nameEn }, actorId });

      const first = await captureRaise(client, () => save("Newer save"));
      const second = await captureRaise(client, () => save("Older save"));
      await actAsSuperuser(client);

      expect(first).toBeNull();
      expect(second).toContain("COMPANY_UPDATE_CONFLICT");
      expect((await storedCompany(client, A.id)).name_en).toBe("Newer save");
      expect(await updateAudits(client, A.id)).toBe(1);
    });
  });

  test("keeps the row and its version when the audit insert fails", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      const version = await loadedVersion(client, A.id);
      const before = await storedCompany(client, A.id);
      await client.query(`
        create function public.test_refuse_platform_audit() returns trigger
        language plpgsql as $$ begin raise exception 'AUDIT_UNAVAILABLE'; end; $$`);
      await client.query(`
        create trigger test_refuse_platform_audit before insert on public.platform_audit_log
        for each row execute function public.test_refuse_platform_audit()`);

      const refused = await captureRaise(client, () =>
        saveAsPlatform(client, { companyId: A.id, version, patch: { name_en: "Lost" }, actorId }),
      );
      await actAsSuperuser(client);

      expect(refused).toContain("AUDIT_UNAVAILABLE");
      expect(await storedCompany(client, A.id)).toEqual(before);
    });
  });

  test("checks the version of a save with nothing to change, and audits none", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      const version = await loadedVersion(client, A.id);
      const stale = "2000-01-01 00:00:00+00";

      const current = await captureRaise(client, () =>
        saveAsPlatform(client, { companyId: A.id, version, patch: {}, actorId }),
      );
      const outdated = await captureRaise(client, () =>
        saveAsPlatform(client, { companyId: A.id, version: stale, patch: {}, actorId }),
      );
      await actAsSuperuser(client);

      expect(current).toBeNull();
      expect(outdated).toContain("COMPANY_UPDATE_CONFLICT");
      expect((await storedCompany(client, A.id)).version).toBe(version);
      expect(await updateAudits(client, A.id)).toBe(0);
    });
  });

  test("refuses a key that is not a name or contact field", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actorId = await seedPlatformAdmin(client);
      const version = await loadedVersion(client, A.id);

      const refused = await captureRaise(client, () =>
        saveAsPlatform(client, { companyId: A.id, version, patch: { status: "active" }, actorId }),
      );
      await actAsSuperuser(client);

      expect(refused).toContain("COMPANY_PATCH_INVALID");
    });
  });

  test("only service_role can execute it", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ role: string; allowed: boolean }>(
        `select r as role, has_function_privilege(r, $1, 'execute') as allowed
           from unnest(array['anon', 'authenticated', 'company_service', 'service_role']) r`,
        ["public.platform_update_company(uuid, timestamptz, jsonb, uuid)"],
      );
      expect(Object.fromEntries(rows.map((row) => [row.role, row.allowed]))).toEqual({
        anon: false,
        authenticated: false,
        company_service: false,
        service_role: true,
      });
    });
  });
});
