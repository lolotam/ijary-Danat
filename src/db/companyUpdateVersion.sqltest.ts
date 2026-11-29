import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يحدّث اسم الشركة الإنجليزي بشرط نسخة الصف، كما يفعل `platformUpdateCompany`، ويعيد عدد الصفوف التي تغيّرت.
 */
async function updateAtVersion(
  client: PoolClient,
  companyId: string,
  nameEn: string,
  version: string,
): Promise<number> {
  const { rowCount } = await client.query(
    `update public.companies set name_en = $2 where id = $1 and updated_at = $3::timestamptz`,
    [companyId, nameEn, version],
  );
  return rowCount ?? 0;
}

describe("the company row version", () => {
  test("lets only the first of two saves built on the same version change the row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await actAsSuperuser(client);
      // Inside one transaction `now()` does not move, so the loaded version is
      // set in the past to stand for a row read in an earlier request. Replica
      // mode skips `set_updated_at` for this setup write only; the saves below
      // run with the trigger, which is what moves the version.
      await client.query("set local session_replication_role = replica");
      const { rows } = await client.query<{ version: string }>(
        `update public.companies set updated_at = now() - interval '1 minute'
          where id = $1 returning updated_at::text as version`,
        [A.id],
      );
      const loaded = rows[0].version;
      await client.query("set local session_replication_role = origin");

      expect(await updateAtVersion(client, A.id, "Newer save", loaded)).toBe(1);
      expect(await updateAtVersion(client, A.id, "Older save", loaded)).toBe(0);

      const { rows: stored } = await client.query<{ name_en: string }>(
        `select name_en from public.companies where id = $1`,
        [A.id],
      );
      expect(stored[0].name_en).toBe("Newer save");
    });
  });
});
