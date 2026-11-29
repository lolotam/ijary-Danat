import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import {
  addPlatformAdmin,
  consumeAs,
  type ConsumeResult,
  insertCode,
  insertToken,
  NO_ATTEMPT,
  recordAmbiguousAs,
  releaseAs,
  reserveWriteAs,
} from "@/db/passwordResetSql.testkit";
import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يحجز خانة حد معدل بدور `company_service` ويعيد نتيجة الحجز.
 */
async function reserveAs(
  client: PoolClient,
  companyId: string,
  kind: "request" | "send" | "user_send",
  accountKey: string,
  ip: string,
): Promise<string> {
  return runAsCompanyService(client, companyId, async () => {
    const { rows } = await client.query<{ result: string }>(
      `select public.reserve_password_reset_slot($1, $2, $3) as result`,
      [kind, accountKey, ip],
    );
    return rows[0].result;
  });
}

describe("password_reset_codes verify (migration 345)", () => {
  test("the right hash consumes once and returns the user; a second use reads consumed", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      expect(await consumeAs(client, A.id, id, "good-hash")).toEqual({
        status: "ok",
        user_id: A.users.admin.id,
        attempt_id: expect.any(String),
      });
      expect(await consumeAs(client, A.id, id, "good-hash")).toEqual({
        status: "consumed",
        ...NO_ATTEMPT,
      });
    });
  });

  test("the 5th wrong code locks the request, and the right code no longer works", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      const statuses: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await consumeAs(client, A.id, id, "wrong")).status);
      }
      expect(statuses).toEqual(["invalid", "invalid", "invalid", "invalid", "locked"]);
      expect((await consumeAs(client, A.id, id, "good-hash")).status).toBe("locked");
    });
  });

  test("an expired request reads expired even with the right code", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id, {
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect((await consumeAs(client, A.id, id, "good-hash")).status).toBe("expired");
    });
  });

  test("a decoy request (no user, no hash) can never verify", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, null, { codeHash: null });
      expect(await consumeAs(client, A.id, id, "anything")).toEqual({
        status: "invalid",
        ...NO_ATTEMPT,
      });
    });
  });

  test("company B cannot read or consume company A's request", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      const visible = await runAsCompanyService(client, B.id, async () => {
        const { rows } = await client.query(
          `select id from public.password_reset_codes where id = $1`,
          [id],
        );
        return rows.length;
      });
      expect(visible).toBe(0);
      expect(await consumeAs(client, B.id, id, "good-hash")).toEqual({
        status: "invalid",
        ...NO_ATTEMPT,
      });
      expect(await consumeAs(client, A.id, id, "good-hash")).toEqual({
        status: "ok",
        user_id: A.users.admin.id,
        attempt_id: expect.any(String),
      });
    });
  });

  test("unconsume reopens a consumed request so the code works again (D7)", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      const consumed = await consumeAs(client, A.id, id, "good-hash");
      expect(consumed.status).toBe("ok");
      // The rejected attempt also frees its in-flight reservation, as the app does.
      await runAsCompanyService(client, A.id, () =>
        client.query(`select public.unconsume_password_reset_code($1, $2)`, [
          id,
          consumed.attempt_id,
        ]),
      );
      await releaseAs(client, A.id, A.users.admin.id, consumed.attempt_id);
      expect((await consumeAs(client, A.id, id, "good-hash")).status).toBe("ok");
    });
  });
});

/**
 * يقرأ حالة الاستهلاك لطلب رمز ورابط بصفة Superuser.
 */
async function recoveryState(
  client: PoolClient,
  codeId: string,
  tokenId: string,
): Promise<{ codeConsumed: boolean; tokenUsed: boolean }> {
  const { rows } = await client.query<{ code_consumed: boolean; token_used: boolean }>(
    `select (select consumed_at is not null from public.password_reset_codes where id = $1) as code_consumed,
            (select used_at is not null from public.password_reset_tokens where id = $2) as token_used`,
    [codeId, tokenId],
  );
  return { codeConsumed: rows[0].code_consumed, tokenUsed: rows[0].token_used };
}

describe("one recovery wins per user (migration 345, D6/D7)", () => {
  test("a consumed code invalidates the user's other open code and emailed link", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const winner = await insertCode(client, A.id, A.users.admin.id);
      const other = await insertCode(client, A.id, A.users.admin.id);
      const token = await insertToken(client, A.id, A.users.admin.id, "token-hash-1");

      expect((await consumeAs(client, A.id, winner, "good-hash")).status).toBe("ok");
      await actAsSuperuser(client);

      expect(await recoveryState(client, other, token)).toEqual({
        codeConsumed: true,
        tokenUsed: true,
      });
    });
  });

  test("a consumed link invalidates open codes, works once, and is invisible to company B", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      const token = await insertToken(client, A.id, A.users.admin.id, "token-hash-2");
      const consumeToken = (companyId: string) =>
        runAsCompanyService(client, companyId, async () => {
          const { rows } = await client.query<ConsumeResult>(
            `select status, user_id, attempt_id from public.consume_password_reset_token($1)`,
            ["token-hash-2"],
          );
          return rows[0];
        });

      expect((await consumeToken(B.id)).status).toBe("invalid");
      const consumed = await consumeToken(A.id);
      expect(consumed).toEqual({
        status: "ok",
        user_id: A.users.admin.id,
        attempt_id: expect.any(String),
      });
      // While its own reset is in flight the link reads held; once freed, consumed.
      expect((await consumeToken(A.id)).status).toBe("held");
      await releaseAs(client, A.id, A.users.admin.id, consumed.attempt_id);
      expect((await consumeToken(A.id)).status).toBe("consumed");
      await actAsSuperuser(client);
      expect(await recoveryState(client, code, token)).toEqual({
        codeConsumed: true,
        tokenUsed: true,
      });
    });
  });

  test("unconsume is refused once a reset of that user succeeded since the consume", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const id = await insertCode(client, A.id, A.users.admin.id);

      const consumed = await consumeAs(client, A.id, id, "good-hash");
      expect(consumed.status).toBe("ok");
      const reopened = await runAsCompanyService(client, A.id, async () => {
        await client.query(`select public.finalize_password_reset($1, $2)`, [
          A.users.admin.id,
          consumed.attempt_id,
        ]);
        const { rows } = await client.query<{ reopened: boolean }>(
          `select public.unconsume_password_reset_code($1, $2) as reopened`,
          [id, consumed.attempt_id],
        );
        return rows[0].reopened;
      });

      expect(reopened).toBe(false);
      expect((await consumeAs(client, A.id, id, "good-hash")).status).toBe("consumed");
    });
  });

  test("an ambiguous outcome holds every consume of that user for two minutes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      const token = await insertToken(client, A.id, A.users.admin.id, "token-hash-held");
      const attempt = await reserveWriteAs(client, A.id, A.users.admin.id);
      expect(await recordAmbiguousAs(client, A.id, A.users.admin.id, attempt)).toBe(true);

      expect((await consumeAs(client, A.id, code, "good-hash")).status).toBe("held");
      // A wrong guess during the hold reads like any wrong code (a decoy's answer),
      // so the hold never tells a request id holder that a real account exists.
      expect((await consumeAs(client, A.id, code, "wrong-hash")).status).toBe("invalid");
      const tokenStatus = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ status: string }>(
          `select status from public.consume_password_reset_token($1)`,
          ["token-hash-held"],
        );
        return rows[0].status;
      });
      expect(tokenStatus).toBe("held");
      await actAsSuperuser(client);
      expect(await recoveryState(client, code, token)).toEqual({
        codeConsumed: false,
        tokenUsed: false,
      });
    });
  });

  test("the hold ends after two minutes and never reaches another company", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      const code = await insertCode(client, A.id, A.users.admin.id);
      // A hold logged in company B for the same user id must not reach company A.
      await client.query(
        `insert into public.password_reset_events (company_id, kind, account_key)
         values ($1, 'ambiguous', $2)`,
        [B.id, A.users.admin.id],
      );
      const attempt = await reserveWriteAs(client, A.id, A.users.admin.id);
      expect(await recordAmbiguousAs(client, A.id, A.users.admin.id, attempt)).toBe(true);
      await client.query(
        `update public.password_reset_events set created_at = now() - interval '3 minutes'
          where company_id = $1 and kind = 'ambiguous'`,
        [A.id],
      );

      expect((await consumeAs(client, A.id, code, "good-hash")).status).toBe("ok");
    });
  });
});

describe("password reset rate limits (migration 345, D5)", () => {
  test("an account gets 3 sends per 15 minutes, then account_limited", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const results: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        results.push(await reserveAs(client, A.id, "send", "acct-1", `10.0.0.${i}`));
      }
      expect(results).toEqual(["allowed", "allowed", "allowed", "account_limited"]);
    });
  });

  test("an account gets 10 sends per 24 hours across older windows", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await client.query(
        `insert into public.password_reset_events (company_id, kind, account_key, client_ip, created_at)
         select $1, 'send', 'acct-2', '10.0.0.1', now() - interval '1 hour' * g
           from generate_series(1, 10) g`,
        [A.id],
      );
      expect(await reserveAs(client, A.id, "send", "acct-2", "10.0.0.1")).toBe("account_limited");
    });
  });

  test("an IP gets 10 requests per 15 minutes, then ip_limited", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const results: string[] = [];
      for (let i = 0; i < 11; i += 1) {
        results.push(await reserveAs(client, A.id, "request", `id-hash-${i}`, "10.9.9.9"));
      }
      expect(results.slice(0, 10).every((r) => r === "allowed")).toBe(true);
      expect(results[10]).toBe("ip_limited");
    });
  });

  test("the hidden per-user cap counts apart from the identifier-hash limit", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const results: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        results.push(await reserveAs(client, A.id, "send", `id-hash-${i}`, "10.0.0.1"));
        results.push(await reserveAs(client, A.id, "user_send", "user-1", "10.0.0.1"));
      }
      expect(results.every((r) => r === "allowed")).toBe(true);
      expect(await reserveAs(client, A.id, "user_send", "user-1", "10.0.0.1")).toBe(
        "account_limited",
      );
      expect(await reserveAs(client, A.id, "send", "id-hash-new", "10.0.0.1")).toBe("allowed");
    });
  });

  test("company A's counters never limit company B", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      for (let i = 0; i < 3; i += 1) {
        await reserveAs(client, A.id, "send", "same-key", "10.0.0.1");
      }
      expect(await reserveAs(client, A.id, "send", "same-key", "10.0.0.1")).toBe("account_limited");
      expect(await reserveAs(client, B.id, "send", "same-key", "10.0.0.1")).toBe("allowed");
    });
  });

  test("company_service cannot rewrite the events log", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await reserveAs(client, A.id, "send", "acct-3", "10.0.0.1");
      const message = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () => client.query(`delete from public.password_reset_events`)),
      );
      expect(message).toContain("permission denied");
    });
  });
});

describe("browser roles and the platform tables (migration 349)", () => {
  test("a signed-in staff user has no access to company reset codes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await insertCode(client, A.id, A.users.admin.id);
      const message = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () => client.query(`select id from public.password_reset_codes`)),
      );
      expect(message).toContain("permission denied");
    });
  });

  test("authenticated and company_service cannot read the platform reset codes", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await actAs(client, "authenticated", A.users.admin.id);
      const asUser = await captureRaise(client, () =>
        client.query(`select id from public.platform_password_reset_codes`),
      );
      await actAsSuperuser(client);
      const asService = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () =>
          client.query(`select id from public.platform_password_reset_codes`),
        ),
      );
      expect(asUser).toContain("permission denied");
      expect(asService).toContain("permission denied");
    });
  });

  test("service_role verifies a platform code once", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const { rows } = await client.query<{ id: string }>(
        `insert into public.platform_password_reset_codes
           (user_id, identifier_hash, code_hash, expires_at)
         values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
        [A.users.admin.id],
      );
      await actAs(client, "service_role");
      const first = await client.query<ConsumeResult>(
        `select * from public.consume_platform_password_reset_code($1, 'good-hash')`,
        [rows[0].id],
      );
      const second = await client.query<ConsumeResult>(
        `select * from public.consume_platform_password_reset_code($1, 'good-hash')`,
        [rows[0].id],
      );
      await actAsSuperuser(client);
      expect(first.rows[0]).toEqual({
        status: "ok",
        user_id: A.users.admin.id,
        attempt_id: expect.any(String),
      });
      expect(second.rows[0].status).toBe("consumed");
    });
  });

  test("an ambiguous platform outcome holds the next platform consume", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await addPlatformAdmin(client, A.users.admin.id);
      const { rows } = await client.query<{ id: string }>(
        `insert into public.platform_password_reset_codes
           (user_id, identifier_hash, code_hash, expires_at)
         values ($1, 'ih', 'good-hash', now() + interval '10 minutes') returning id`,
        [A.users.admin.id],
      );
      await actAs(client, "service_role");
      const reserved = await client.query<{ attempt: string }>(
        `select public.reserve_platform_password_write($1) as attempt`,
        [A.users.admin.id],
      );
      await client.query(`select public.record_platform_password_reset_ambiguous($1, $2)`, [
        A.users.admin.id,
        reserved.rows[0].attempt,
      ]);
      const held = await client.query<ConsumeResult>(
        `select * from public.consume_platform_password_reset_code($1, 'good-hash')`,
        [rows[0].id],
      );
      const guess = await client.query<ConsumeResult>(
        `select * from public.consume_platform_password_reset_code($1, 'wrong-hash')`,
        [rows[0].id],
      );
      await actAsSuperuser(client);
      expect(held.rows[0].status).toBe("held");
      expect(guess.rows[0].status).toBe("invalid");
    });
  });
});
