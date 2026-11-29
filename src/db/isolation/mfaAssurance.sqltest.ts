import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يضيف عامل تحقق ثنائي للمستخدم في `auth.mfa_factors` بالحالة المحددة للاختبار.
 */
async function seedMfaFactor(
  client: PoolClient,
  userId: string,
  status: "verified" | "unverified",
): Promise<void> {
  await client.query(
    `insert into auth.mfa_factors (user_id, friendly_name, factor_type, status)
     values ($1, 'Test TOTP', 'totp', $2)`,
    [userId, status],
  );
}

/**
 * ينشئ عقاراً تجريبياً للشركة ويعيد رمزه.
 *
 * The code comes back so a test can count this fixture's visibility alone
 * instead of every property the demo seed leaves in the database.
 */
async function seedProperty(client: PoolClient, companyId: string): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const code = `P-${tag}`;
  await client.query(
    `insert into public.properties (code, company_id, name_ar, name_en)
     values ($1, $2, $3, $4)`,
    [code, companyId, `عقار ${tag}`, `Property ${tag}`],
  );
  return code;
}

/**
 * يعدّ العقارات التي يراها المستدعي الحالي لرمز واحد محدد.
 *
 * Scoped to a single seeded row so the count answers "is this fixture visible
 * to the caller?" and not "how many properties does the database hold?".
 */
async function countVisibleProperties(client: PoolClient, propertyCode: string): Promise<number> {
  const { rows } = await client.query<{ cnt: number }>(
    `select count(*)::int as cnt from public.properties where code = $1`,
    [propertyCode],
  );
  return rows[0].cnt;
}

/** حالة جلسة الدعم المزروعة: مفتوحة، منتهية (`ended_at`)، أو منتهية الصلاحية. */
type SupportSessionState = "open" | "ended" | "expired";

/**
 * ينشئ مشرف منصة وجلسة دعم بحالة محددة للمستخدم المستهدف ويعيد معرّفيهما.
 *
 * The state is the whole point of the fixture: `current_company_id()` resolves
 * the company for an open session only, so an ended or expired session must
 * leave the caller with no company at all.
 */
async function seedSupportSession(
  client: PoolClient,
  companyId: string,
  targetUserId: string,
  state: SupportSessionState = "open",
): Promise<{ impersonatorId: string; sessionId: string }> {
  const impersonatorId = randomUUID();
  await client.query(
    `insert into auth.users (id, instance_id, aud, role, email)
     values ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2)`,
    [impersonatorId, `${impersonatorId}@platform.ijary.invalid`],
  );
  await client.query(
    `insert into public.platform_admins (user_id, full_name, is_active)
     values ($1, 'Support Admin', true)`,
    [impersonatorId],
  );

  // The table refuses a session that ends before it starts, so the expired
  // fixture has to start in the past as well.
  const now = Date.now();
  const startedAt = new Date(state === "expired" ? now - 61 * 60_000 : now);
  const expiresAt = new Date(state === "expired" ? now - 60_000 : now + 60 * 60_000);
  const endedAt = state === "ended" ? new Date(now) : null;

  const { rows } = await client.query<{ id: string }>(
    `insert into public.impersonation_sessions (
       platform_admin_id, company_id, target_user_id, reason, started_at, expires_at, ended_at
     ) values ($1, $2, $3, $4, $5, $6, $7)
     returning id`,
    [impersonatorId, companyId, targetUserId, "MFA assurance test", startedAt, expiresAt, endedAt],
  );
  return { impersonatorId, sessionId: rows[0].id };
}

/** سيناريو جلسة عادية: مستوى التحقق وحالة عامل MFA والنتيجة المتوقعة. */
interface OrdinaryAuthCase {
  label: string;
  /**
   * `null` = الرمز لا يحمل ادعاء `aal` إطلاقاً، فتسقط الحالة في
   * `coalesce(v_claims ->> 'aal', 'aal1')` داخل `current_company_id()`.
   */
  aal: "aal1" | "aal2" | null;
  factorStatus: "verified" | "unverified" | null;
  expectsCompany: boolean;
}

const ORDINARY_AUTH_CASES: OrdinaryAuthCase[] = [
  {
    label: "aal1 + verified factor returns null and hides company rows",
    aal: "aal1",
    factorStatus: "verified",
    expectsCompany: false,
  },
  {
    label: "aal2 + verified factor returns the user's company id",
    aal: "aal2",
    factorStatus: "verified",
    expectsCompany: true,
  },
  {
    label: "aal1 + no factor returns the user's company id",
    aal: "aal1",
    factorStatus: null,
    expectsCompany: true,
  },
  {
    label: "aal1 + unverified factor returns the user's company id",
    aal: "aal1",
    factorStatus: "unverified",
    expectsCompany: true,
  },
  {
    label: "jwt without an aal claim + verified factor returns null and hides company rows",
    aal: null,
    factorStatus: "verified",
    expectsCompany: false,
  },
];

/** جلسات الدعم المغلقة التي يجب ألا تمنح أي شركة مهما كانت حالة عامل التحقق. */
const CLOSED_SUPPORT_SESSION_CASES: Array<{ label: string; state: SupportSessionState }> = [
  { label: "ended", state: "ended" },
  { label: "expired", state: "expired" },
];

/** حالات `is_staff` للمستخدم نفسه بعامل موثّق: الفرق الوحيد هو مستوى `aal`. */
const IS_STAFF_CASES: Array<{
  label: string;
  aal: "aal1" | "aal2";
  expectsStaff: boolean;
}> = [
  {
    label: "is_staff is false at aal1 when the user has a verified factor",
    aal: "aal1",
    expectsStaff: false,
  },
  {
    label: "is_staff is true at aal2 for the same user",
    aal: "aal2",
    expectsStaff: true,
  },
];

describe("current_company_id() AAL2 enforcement (migration 342)", () => {
  test.each(ORDINARY_AUTH_CASES)("$label", async ({ aal, factorStatus, expectsCompany }) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const propertyCode = await seedProperty(client, A.id);

      if (factorStatus !== null) {
        await seedMfaFactor(client, A.users.admin.id, factorStatus);
      }

      await runAsUser(
        client,
        A.users.admin,
        async () => {
          const { rows: cidRows } = await client.query<{ cid: string | null }>(
            `select public.current_company_id() as cid`,
          );
          expect(cidRows[0].cid).toBe(expectsCompany ? A.id : null);

          // Control: the same seeded row is visible once the gate lets the
          // session through, so a zero count here is the gate hiding the row
          // and not a fixture that was never inserted.
          expect(await countVisibleProperties(client, propertyCode)).toBe(expectsCompany ? 1 : 0);
        },
        aal === null ? {} : { aal },
      );
    });
  });

  test("support session at aal1 still resolves the company even when the target user has a verified factor", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const propertyCode = await seedProperty(client, A.id);
      await seedMfaFactor(client, A.users.admin.id, "verified");
      const { impersonatorId, sessionId } = await seedSupportSession(
        client,
        A.id,
        A.users.admin.id,
      );

      await runAsUser(
        client,
        A.users.admin,
        async () => {
          const { rows } = await client.query<{ cid: string | null }>(
            `select public.current_company_id() as cid`,
          );
          expect(rows[0].cid).toBe(A.id);
          expect(await countVisibleProperties(client, propertyCode)).toBe(1);
        },
        {
          aal: "aal1",
          impersonator: impersonatorId,
          impersonation_session: sessionId,
        },
      );
    });
  });

  test.each(CLOSED_SUPPORT_SESSION_CASES)(
    "an $label support session grants no company at aal1 even with a verified factor",
    async ({ state }) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);
        const propertyCode = await seedProperty(client, A.id);
        await seedMfaFactor(client, A.users.admin.id, "verified");
        const { impersonatorId, sessionId } = await seedSupportSession(
          client,
          A.id,
          A.users.admin.id,
          state,
        );

        await runAsUser(
          client,
          A.users.admin,
          async () => {
            const { rows: cidRows } = await client.query<{ cid: string | null }>(
              `select public.current_company_id() as cid`,
            );
            expect(cidRows[0].cid).toBeNull();
            expect(await countVisibleProperties(client, propertyCode)).toBe(0);
          },
          {
            aal: "aal1",
            impersonator: impersonatorId,
            impersonation_session: sessionId,
          },
        );
      });
    },
  );

  test.each(IS_STAFF_CASES)("$label", async ({ aal, expectsStaff }) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const propertyCode = await seedProperty(client, A.id);
      await seedMfaFactor(client, A.users.admin.id, "verified");

      await runAsUser(
        client,
        A.users.admin,
        async () => {
          const { rows } = await client.query<{ staff: boolean }>(
            `select public.is_staff($1::uuid) as staff`,
            [A.users.admin.id],
          );
          expect(rows[0].staff).toBe(expectsStaff);
          expect(await countVisibleProperties(client, propertyCode)).toBe(expectsStaff ? 1 : 0);
        },
        { aal },
      );
    });
  });

  test("company_service token with company_id claim resolves the company unchanged", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const propertyCode = await seedProperty(client, A.id);

      await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ cid: string | null }>(
          `select public.current_company_id() as cid`,
        );
        expect(rows[0].cid).toBe(A.id);
        expect(await countVisibleProperties(client, propertyCode)).toBe(1);
      });
    });
  });
});
