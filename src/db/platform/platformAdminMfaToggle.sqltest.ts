import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { actAsUserWithAal, seedAuthUser } from "@/db/platform/platformAdminFixtures";
import { closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * ينشئ صف مشرف منصة للمستخدم مع تحديد حالتَي `is_active` و `mfa_enabled`.
 */
async function grantPlatformAdminWithMfaFlag(
  client: PoolClient,
  userId: string,
  options: { isActive: boolean; mfaEnabled: boolean },
): Promise<void> {
  await client.query(
    `insert into public.platform_admins (user_id, full_name, is_active, mfa_enabled)
     values ($1, $2, $3, $4)`,
    [userId, `Platform Admin ${userId.slice(0, 8)}`, options.isActive, options.mfaEnabled],
  );
}

/**
 * ينتحل دور مستخدم بلا ادعاء `aal` إطلاقاً، مع إبقاء معرّف المستخدم.
 *
 * The claims blob is emptied instead of carrying a missing `aal` key, so the
 * function has to fall back to "no `aal2` claim" and not to a readable blob.
 */
async function actAsUserWithoutAalClaim(client: PoolClient, userId: string): Promise<void> {
  await client.query("select set_config('request.jwt.claims', '', true)");
  await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
  await client.query("select set_config('request.jwt.claim.role', $1, true)", ["authenticated"]);
  await client.query("select set_config('role', $1, true)", ["authenticated"]);
}

describe("is_platform_admin() with mfa_enabled flag (353)", () => {
  const CASES = [
    {
      name: "flag false + aal1 gives true",
      isActive: true,
      mfaEnabled: false,
      aal: "aal1",
      expected: true,
    },
    {
      name: "flag true + aal1 gives false",
      isActive: true,
      mfaEnabled: true,
      aal: "aal1",
      expected: false,
    },
    {
      name: "flag true + aal2 gives true",
      isActive: true,
      mfaEnabled: true,
      aal: "aal2",
      expected: true,
    },
    {
      name: "inactive row with flag false gives false",
      isActive: false,
      mfaEnabled: false,
      aal: "aal1",
      expected: false,
    },
  ] as const;

  test.each(CASES)("$name", async ({ isActive, mfaEnabled, aal, expected }) => {
    await withRollback(async (client) => {
      const userId = await seedAuthUser(client);
      await grantPlatformAdminWithMfaFlag(client, userId, { isActive, mfaEnabled });
      await actAsUserWithAal(client, userId, aal);

      const { rows } = await client.query<{ is_admin: boolean }>(
        `select public.is_platform_admin() as is_admin`,
      );

      expect(rows[0].is_admin).toBe(expected);
    });
  });

  test("flag false and no aal claim gives true", async () => {
    await withRollback(async (client) => {
      const userId = await seedAuthUser(client);
      await grantPlatformAdminWithMfaFlag(client, userId, {
        isActive: true,
        mfaEnabled: false,
      });
      await actAsUserWithAal(client, userId, null);

      const { rows } = await client.query<{ is_admin: boolean }>(
        `select public.is_platform_admin() as is_admin`,
      );

      expect(rows[0].is_admin).toBe(true);
    });
  });

  test("flag true and no claims at all gives false", async () => {
    await withRollback(async (client) => {
      const userId = await seedAuthUser(client);
      await grantPlatformAdminWithMfaFlag(client, userId, {
        isActive: true,
        mfaEnabled: true,
      });
      await actAsUserWithoutAalClaim(client, userId);

      const { rows } = await client.query<{ is_admin: boolean }>(
        `select public.is_platform_admin() as is_admin`,
      );

      expect(rows[0].is_admin).toBe(false);
    });
  });

  test("an inactive row with flag false and aal2 gives false", async () => {
    await withRollback(async (client) => {
      const userId = await seedAuthUser(client);
      await grantPlatformAdminWithMfaFlag(client, userId, {
        isActive: false,
        mfaEnabled: false,
      });
      await actAsUserWithAal(client, userId, "aal2");

      const { rows } = await client.query<{ is_admin: boolean }>(
        `select public.is_platform_admin() as is_admin`,
      );

      expect(rows[0].is_admin).toBe(false);
    });
  });
});
