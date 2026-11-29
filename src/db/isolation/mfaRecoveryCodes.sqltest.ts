import { randomBytes } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import {
  actAsCompanyService,
  runAsCompanyService,
  runAsUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يبني بصمة رمز استرداد عشوائية بطول بصمة `HMAC-SHA256` السداسية عشرية.
 *
 * The shape only has to be a stable hex string: the pepper and the hashing
 * live in `src/lib/mfaRecoveryCode.server.ts`, and this suite asserts the
 * database's isolation and one-use behaviour, never the cryptography.
 */
function randomCodeHash(): string {
  return randomBytes(32).toString("hex");
}

/**
 * يدرج رمز استرداد واحداً لشركة بصفة Superuser، متجاوزاً سياسات RLS.
 *
 * The rows are seeded outside any company context on purpose: the fixture has
 * to place a row in company B so the test can then prove that company A's
 * `company_service` token never reaches it.
 */
async function seedCompanyRecoveryCode(
  client: PoolClient,
  companyId: string,
  userId: string,
  codeHash: string,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.mfa_recovery_codes (company_id, user_id, code_hash)
     values ($1, $2, $3)`,
    [companyId, userId, codeHash],
  );
}

/**
 * يدرج رمز استرداد واحداً في جدول المنصة بصفة Superuser.
 */
async function seedPlatformRecoveryCode(
  client: PoolClient,
  userId: string,
  codeHash: string,
): Promise<void> {
  await actAsSuperuser(client);
  await client.query(
    `insert into public.platform_mfa_recovery_codes (user_id, code_hash)
     values ($1, $2)`,
    [userId, codeHash],
  );
}

/** الأدوار التي يجب أن ترفض الوصول إلى جدول رموز استرداد المنصة. */
const PLATFORM_DENIED_ROLES = ["anon", "authenticated", "company_service"] as const;

describe("mfa recovery codes: company isolation (migration 343)", () => {
  test("company_service for company A sees and updates only A's rows, never B's", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const hashA = randomCodeHash();
      const hashB = randomCodeHash();
      await seedCompanyRecoveryCode(client, A.id, A.users.admin.id, hashA);
      await seedCompanyRecoveryCode(client, B.id, B.users.admin.id, hashB);

      await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ code_hash: string }>(
          `select code_hash from public.mfa_recovery_codes order by code_hash`,
        );
        expect(rows.map((row) => row.code_hash)).toEqual([hashA]);

        // The update is filtered by the same policy: company B's row is not
        // merely invisible to a SELECT, it cannot be consumed either.
        const { rowCount } = await client.query(
          `update public.mfa_recovery_codes set used_at = now() where code_hash = $1`,
          [hashB],
        );
        expect(rowCount).toBe(0);
      });

      // Control: both fixtures exist and neither was consumed, so the zero
      // above is the policy and not a missing row.
      const { rows: after } = await client.query<{ code_hash: string; unused: boolean }>(
        `select code_hash, (used_at is null) as unused
           from public.mfa_recovery_codes
          order by code_hash`,
      );
      expect(after).toHaveLength(2);
      expect(after.find((row) => row.code_hash === hashA)?.unused).toBe(true);
      expect(after.find((row) => row.code_hash === hashB)?.unused).toBe(true);
    });
  });

  test("the atomic consume marks one row and a second identical consume returns no row", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const codeHash = randomCodeHash();
      await seedCompanyRecoveryCode(client, A.id, A.users.admin.id, codeHash);

      await runAsCompanyService(client, A.id, async () => {
        const first = await client.query<{ id: string }>(
          `update public.mfa_recovery_codes
              set used_at = now()
            where user_id = $1
              and company_id = $2
              and code_hash = $3
              and used_at is null
          returning id`,
          [A.users.admin.id, A.id, codeHash],
        );
        expect(first.rows).toHaveLength(1);

        // The very same statement a second time must find nothing: `used_at is
        // null` is what makes the code one-use.
        const second = await client.query<{ id: string }>(
          `update public.mfa_recovery_codes
              set used_at = now()
            where user_id = $1
              and company_id = $2
              and code_hash = $3
              and used_at is null
          returning id`,
          [A.users.admin.id, A.id, codeHash],
        );
        expect(second.rows).toEqual([]);
      });
    });
  });

  test("an authenticated user of its own company cannot select or insert recovery codes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await seedCompanyRecoveryCode(client, A.id, A.users.admin.id, randomCodeHash());

      await runAsUser(
        client,
        A.users.admin,
        async () => {
          // The user belongs to A and is at aal2, so the company context is
          // there — the table privilege is what refuses the statement.
          const selectError = await captureRaise(client, () =>
            client.query(`select id from public.mfa_recovery_codes`),
          );
          expect(selectError).toMatch(/permission denied/i);

          const insertError = await captureRaise(client, () =>
            client.query(
              `insert into public.mfa_recovery_codes (company_id, user_id, code_hash)
               values ($1, $2, $3)`,
              [A.id, A.users.admin.id, randomCodeHash()],
            ),
          );
          expect(insertError).toMatch(/permission denied/i);
        },
        { aal: "aal2" },
      );
    });
  });
});

describe("mfa recovery codes: the platform table is service_role only (migration 343)", () => {
  test.each(PLATFORM_DENIED_ROLES)(
    "%s gets permission denied on platform_mfa_recovery_codes",
    async (role) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);

        if (role === "company_service") {
          await actAsCompanyService(client, A.id);
        } else {
          await actAs(client, role);
        }

        const selectError = await captureRaise(client, () =>
          client.query(`select id from public.platform_mfa_recovery_codes`),
        );
        expect(selectError).toMatch(/permission denied/i);

        const insertError = await captureRaise(client, () =>
          client.query(
            `insert into public.platform_mfa_recovery_codes (user_id, code_hash)
             values ($1, $2)`,
            [A.users.admin.id, randomCodeHash()],
          ),
        );
        expect(insertError).toMatch(/permission denied/i);

        await actAsSuperuser(client);
      });
    },
  );

  test("service_role can insert and read a platform recovery code", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const codeHash = randomCodeHash();

      await actAs(client, "service_role");
      const { rows: inserted } = await client.query<{ id: string }>(
        `insert into public.platform_mfa_recovery_codes (user_id, code_hash)
         values ($1, $2)
        returning id`,
        [A.users.admin.id, codeHash],
      );
      expect(inserted).toHaveLength(1);

      const { rows: read } = await client.query<{ code_hash: string }>(
        `select code_hash from public.platform_mfa_recovery_codes where id = $1`,
        [inserted[0].id],
      );
      expect(read.map((row) => row.code_hash)).toEqual([codeHash]);

      await actAsSuperuser(client);
    });
  });
});

describe("mfa recovery codes: deleting the auth user cascades both tables (migration 343)", () => {
  test("the rows of both tables disappear with their auth user", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const userId = A.users.admin.id;
      await seedCompanyRecoveryCode(client, A.id, userId, randomCodeHash());
      await seedPlatformRecoveryCode(client, userId, randomCodeHash());

      await client.query(`delete from auth.users where id = $1`, [userId]);

      const { rows: companyRows } = await client.query<{ cnt: number }>(
        `select count(*)::int as cnt from public.mfa_recovery_codes where user_id = $1`,
        [userId],
      );
      expect(companyRows[0].cnt).toBe(0);

      const { rows: platformRows } = await client.query<{ cnt: number }>(
        `select count(*)::int as cnt from public.platform_mfa_recovery_codes where user_id = $1`,
        [userId],
      );
      expect(platformRows[0].cnt).toBe(0);
    });
  });
});
