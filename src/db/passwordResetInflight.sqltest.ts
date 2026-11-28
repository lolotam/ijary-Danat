import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { PASSWORD_UPDATE_TIMEOUT_MS } from "@/auth/passwordUpdateOutcome.server";
import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  addPlatformAdmin,
  consumeAs,
  type ConsumeResult,
  insertCode,
  insertToken,
} from "@/db/passwordResetSql.testkit";
import { actAs, actAsSuperuser, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يستهلك رابط الاستعادة بتجزئته بدور `company_service` ويعيد الحالة.
 */
async function consumeTokenAs(
  client: PoolClient,
  companyId: string,
  tokenHash: string,
): Promise<string> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ status: string }>(
      `select status from public.consume_password_reset_token($1)`,
      [tokenHash],
    );
    return rows[0].status;
  });
}

/**
 * يحرّر حجز «قيد التنفيذ» باسم مالكه بدور `company_service`، كما يفعل الخادم.
 */
async function releaseAs(
  client: PoolClient,
  companyId: string,
  userId: string,
  ownerId: string,
): Promise<void> {
  await runAsCompanyService(client, companyId, () =>
    client.query(`select public.release_password_reset_inflight($1, $2)`, [userId, ownerId]),
  );
}

/**
 * ينشئ طلب رمز منصة صالحاً لعشر دقائق بصفة Superuser ويعيد معرّفه.
 */
async function insertPlatformCode(client: PoolClient, userId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.platform_password_reset_codes
       (user_id, identifier_hash, code_hash, expires_at)
     values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
    [userId],
  );
  return rows[0].id;
}

/**
 * يستهلك رمز المنصة بدور `service_role` ثم يعود إلى Superuser.
 */
async function consumePlatformAs(
  client: PoolClient,
  id: string,
  hash: string,
): Promise<ConsumeResult> {
  await actAs(client, "service_role");
  const { rows } = await client.query<ConsumeResult>(
    `select * from public.consume_platform_password_reset_code($1, $2)`,
    [id, hash],
  );
  await actAsSuperuser(client);
  return rows[0];
}

describe("the in-flight reservation (migration 348, D7)", () => {
  test("holds every other code and link of the user while a consume is in flight", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const first = await insertCode(client, A.id, A.users.admin.id);
      const second = await insertCode(client, A.id, A.users.admin.id);
      await insertToken(client, A.id, A.users.admin.id, "token-inflight");

      expect((await consumeAs(client, A.id, first, "good-hash")).status).toBe("ok");
      // The consume closed the second code; reopen it so only the reservation decides.
      await client.query(
        `update public.password_reset_codes set consumed_at = null where id = $1`,
        [second],
      );
      await client.query(
        `update public.password_reset_tokens set used_at = null where token_hash = 'token-inflight'`,
      );

      expect(await consumeAs(client, A.id, second, "good-hash")).toEqual({
        status: "held",
        user_id: null,
      });
      expect(await consumeTokenAs(client, A.id, "token-inflight")).toBe("held");
    });
  });

  test("only its owner frees it; once freed the next consume passes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const first = await insertCode(client, A.id, A.users.admin.id);
      const second = await insertCode(client, A.id, A.users.admin.id);
      expect((await consumeAs(client, A.id, first, "good-hash")).status).toBe("ok");
      await client.query(
        `update public.password_reset_codes set consumed_at = null where id = $1`,
        [second],
      );

      await releaseAs(client, A.id, A.users.admin.id, second);
      expect((await consumeAs(client, A.id, second, "good-hash")).status).toBe("held");

      await releaseAs(client, A.id, A.users.admin.id, first);
      expect((await consumeAs(client, A.id, second, "good-hash")).status).toBe("ok");
    });
  });

  test("expires on its own when the server never released it", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const first = await insertCode(client, A.id, A.users.admin.id);
      const second = await insertCode(client, A.id, A.users.admin.id);
      expect((await consumeAs(client, A.id, first, "good-hash")).status).toBe("ok");
      await client.query(
        `update public.password_reset_codes set consumed_at = null where id = $1`,
        [second],
      );
      await client.query(
        `update public.password_reset_inflight set reserved_until = now() - interval '1 second'
          where company_id = $1`,
        [A.id],
      );

      expect((await consumeAs(client, A.id, second, "good-hash")).status).toBe("ok");
    });
  });

  test("outlives the GoTrue timeout the server sets on the password update", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ ms: string }>(
        `select extract(epoch from public.password_reset_inflight_ttl()) * 1000 as ms`,
      );
      expect(Number(rows[0].ms)).toBeGreaterThan(PASSWORD_UPDATE_TIMEOUT_MS);
    });
  });
});

describe("consume rechecks the request and the account (migrations 348-350)", () => {
  test("a null presented hash never matches, and counts as a wrong guess", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      const result = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<ConsumeResult>(
          `select * from public.consume_password_reset_code($1, null)`,
          [id],
        );
        return rows[0];
      });
      const { rows } = await client.query<{ attempts: number }>(
        `select attempts from public.password_reset_codes where id = $1`,
        [id],
      );

      expect(result).toEqual({ status: "invalid", user_id: null });
      expect(rows[0].attempts).toBe(1);
    });
  });

  test("an account deactivated after the send reads invalid for its code and link", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);
      await insertToken(client, A.id, A.users.admin.id, "token-inactive");
      await client.query(`update public.profiles set is_active = false where id = $1`, [
        A.users.admin.id,
      ]);

      expect(await consumeAs(client, A.id, id, "good-hash")).toEqual({
        status: "invalid",
        user_id: null,
      });
      expect(await consumeTokenAs(client, A.id, "token-inactive")).toBe("invalid");
    });
  });

  test("a super admin removed from the roster can no longer use a platform code", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const kept = await insertPlatformCode(client, A.users.admin.id);
      const dropped = await insertPlatformCode(client, A.users.accountant.id);
      await addPlatformAdmin(client, A.users.admin.id);
      await addPlatformAdmin(client, A.users.accountant.id);
      await client.query(`update public.platform_admins set is_active = false where user_id = $1`, [
        A.users.accountant.id,
      ]);

      expect(await consumePlatformAs(client, dropped, "good-hash")).toEqual({
        status: "invalid",
        user_id: null,
      });
      expect(await consumePlatformAs(client, kept, "good-hash")).toEqual({
        status: "ok",
        user_id: A.users.admin.id,
      });
    });
  });
});

describe("link compensation and revoke after a password change (migration 350)", () => {
  test("a definitive rejection reopens the link the person just used", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const token = await insertToken(client, A.id, A.users.admin.id, "token-reopen");
      expect(await consumeTokenAs(client, A.id, "token-reopen")).toBe("ok");

      const reopened = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ reopened: boolean }>(
          `select public.unconsume_password_reset_token($1) as reopened`,
          [token],
        );
        await client.query(`select public.release_password_reset_inflight($1, $2)`, [
          A.users.admin.id,
          token,
        ]);
        return rows[0].reopened;
      });

      expect(reopened).toBe(true);
      expect(await consumeTokenAs(client, A.id, "token-reopen")).toBe("ok");
    });
  });

  test("revoke closes every open code and link, and blocks reopening an earlier consume", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const used = await insertCode(client, A.id, A.users.admin.id);
      expect((await consumeAs(client, A.id, used, "good-hash")).status).toBe("ok");
      await releaseAs(client, A.id, A.users.admin.id, used);
      const open = await insertCode(client, A.id, A.users.admin.id);
      await insertToken(client, A.id, A.users.admin.id, "token-revoked");

      const reopened = await runAsCompanyService(client, A.id, async () => {
        await client.query(`select public.revoke_password_reset_credentials($1)`, [
          A.users.admin.id,
        ]);
        const { rows } = await client.query<{ reopened: boolean }>(
          `select public.unconsume_password_reset_code($1) as reopened`,
          [used],
        );
        return rows[0].reopened;
      });

      expect(reopened).toBe(false);
      expect((await consumeAs(client, A.id, open, "good-hash")).status).toBe("consumed");
      expect(await consumeTokenAs(client, A.id, "token-revoked")).toBe("expired");
    });
  });

  test("revoke in company B leaves company A's codes open", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      await runAsCompanyService(client, B.id, () =>
        client.query(`select public.revoke_password_reset_credentials($1)`, [A.users.admin.id]),
      );

      expect((await consumeAs(client, A.id, id, "good-hash")).status).toBe("ok");
    });
  });

  test("the platform revoke closes the super admin's open codes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const id = await insertPlatformCode(client, A.users.admin.id);

      await actAs(client, "service_role");
      await client.query(`select public.revoke_platform_password_reset_codes($1)`, [
        A.users.admin.id,
      ]);
      await actAsSuperuser(client);

      expect((await consumePlatformAs(client, id, "good-hash")).status).toBe("consumed");
    });
  });
});
