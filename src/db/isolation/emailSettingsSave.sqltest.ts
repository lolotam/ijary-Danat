import { readFileSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";
import type { PoolClient } from "pg";

import { runAsCompanyService, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/*
 * الترحيل 344: ترحيل خيار SMTP القائم يطابق قاعدة المُرسِل، وحفظ الإعدادات يسجّل
 * الإصدار السابق لمفتاح الويب هوك فقط عند تدوير حقيقي.
 */

const MIGRATION = readFileSync("db/migrations/344_company_email_sending_option.sql", "utf8");

/** يعيد طريقة إرسال البريد المخزّنة لشركة. */
async function storedOption(client: PoolClient, companyId: string): Promise<string> {
  const { rows } = await client.query<{ email_sending_option: string }>(
    `select email_sending_option from public.companies where id = $1`,
    [companyId],
  );
  return rows[0].email_sending_option;
}

/**
 * يُنشئ صف SMTP مفعّلاً بكلمة مرور خاصة عند الإصدار 1 والإعداد المعطى، كما تتركه
 * الإعدادات القديمة قبل الترحيل.
 *
 * A string is stored as raw JSON text, for numbers JavaScript cannot write
 * exactly (`587.0`, `587.00000000000001`, a 400-digit port).
 */
async function seedLegacySmtp(client: PoolClient, companyId: string, config: object | string) {
  const { rows } = await client.query<{ id: string }>(
    `insert into public.provider_configs
       (company_id, provider, is_enabled, is_primary, secrets_version, from_email, config)
     values ($1, 'smtp', true, true, 1, 'billing@bayt.test', $2::jsonb) returning id`,
    [companyId, typeof config === "string" ? config : JSON.stringify(config)],
  );
  await client.query(
    `insert into public.company_secrets
       (company_id, owner_kind, owner_id, name, ciphertext, iv, auth_tag, key_version, version)
     values ($1, 'email', $2, 'password', '\\x01', $3, $4, 1, 1)`,
    [companyId, rows[0].id, Buffer.alloc(12), Buffer.alloc(16)],
  );
}

describe("migration 344 SMTP backfill uses the resolver's typed-value rule", () => {
  test.each([
    [
      "a JSON number port beside port_env",
      { host: "smtp.bayt.test", port: 587, port_env: "SMTP_PORT" },
      "smtp",
    ],
    // `provider_configs_secret_references_only` refuses a blank `port_env` on
    // insert, so a JSON null stands in for "not a nonblank string".
    ["a null port_env and no port", { host: "smtp.bayt.test", port_env: null }, "smtp"],
    ["a port only in port_env", { host: "smtp.bayt.test", port_env: "SMTP_PORT" }, "platform"],
    [
      "a blank port beside port_env",
      { host: "smtp.bayt.test", port: " ", port_env: "SMTP_PORT" },
      "platform",
    ],
    ["a non-string host", { host: 1234, port: "587" }, "platform"],
    // JavaScript's trim, which the resolver uses, strips tabs and line breaks.
    ["a tab-only host", { host: "\t\t", port: "587" }, "platform"],
    ["a host of line breaks and NBSP", { host: "\n\u00a0\n", port: "587" }, "platform"],
    [
      "a tab-only port beside port_env",
      { host: "smtp.bayt.test", port: "\t", port_env: "SMTP_PORT" },
      "platform",
    ],
    ["a padded allowed port", { host: "smtp.bayt.test", port: "\t465\n" }, "smtp"],
    // The transport refuses every port off ALLOWED_SMTP_PORTS.
    ["a refused string port", { host: "smtp.bayt.test", port: "2526" }, "platform"],
    ["a refused JSON number port", { host: "smtp.bayt.test", port: 6379 }, "platform"],
    ["an allowed JSON number port", { host: "smtp.bayt.test", port: 2525 }, "smtp"],
    ["a port that is not digits", { host: "smtp.bayt.test", port: "587abc" }, "platform"],
    // Present but of no port type: invalid, never the 587 default.
    ["a boolean port", { host: "smtp.bayt.test", port: true }, "platform"],
    ["an object port", { host: "smtp.bayt.test", port: {} }, "platform"],
    ["an array port", { host: "smtp.bayt.test", port: [] }, "platform"],
    // JSON null counts as absent, like a missing key: the transport's 587.
    ["a JSON null port", { host: "smtp.bayt.test", port: null }, "smtp"],
    // `parseSmtpPort`: leading zeros and a zero fraction are the same port.
    ["a port with a leading zero", { host: "smtp.bayt.test", port: "0587" }, "smtp"],
    ["a port with a zero fraction", { host: "smtp.bayt.test", port: "587.0" }, "smtp"],
    ["a JSON number port with a zero fraction", '{"host":"smtp.bayt.test","port":587.0}', "smtp"],
    ["a port with a nonzero fraction", { host: "smtp.bayt.test", port: "587.5" }, "platform"],
    // A JSON number is read as `JSON.parse` reads it at runtime: as a double.
    [
      "a JSON number port that rounds to 587 as a double",
      '{"host":"smtp.bayt.test","port":587.00000000000001}',
      "smtp",
    ],
    [
      "a JSON number port with a nonzero fraction",
      '{"host":"smtp.bayt.test","port":587.5}',
      "platform",
    ],
    // Never cast unbounded: an oversized or underflowing port must not abort the migration.
    ["an underflowing JSON number port", '{"host":"smtp.bayt.test","port":1e-400}', "platform"],
    ["an oversized string port", { host: "smtp.bayt.test", port: "9".repeat(400) }, "platform"],
    [
      "an oversized JSON number port",
      `{"host":"smtp.bayt.test","port":${"9".repeat(400)}}`,
      "platform",
    ],
    // `isRefusedSmtpHost`: the send-time guard refuses these before any lookup.
    ["a loopback IPv4 host", { host: "127.0.0.1", port: 587 }, "platform"],
    ["a padded private IPv4 host", { host: " 10.1.2.3 ", port: 587 }, "platform"],
    ["a loopback IPv6 host", { host: "::1", port: 587 }, "platform"],
    ["an IPv4-mapped private host", { host: "::ffff:10.0.0.1", port: 587 }, "platform"],
    ["a 6to4 host", { host: "2002::1", port: 587 }, "platform"],
    ["a link-local host with a zone", { host: "fe80::1%eth0", port: 587 }, "platform"],
    ["a public IPv4 host", { host: "93.184.215.14", port: 587 }, "smtp"],
    ["a public IPv6 host", { host: "2606:2800:220:1::1", port: 587 }, "smtp"],
    ["a colon host that is not an address", { host: "1::2::3", port: 587 }, "platform"],
    ["a host with a port in it", { host: "smtp.bayt.test:587", port: 587 }, "platform"],
  ])("%s backfills to %s", async (_label, config, expected) => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await seedLegacySmtp(client, A.id, config);
      await client.query(MIGRATION);
      expect(await storedOption(client, A.id)).toBe(expected);
    });
  });
});

/** يبني عنصر سرّ مشفّر شكلياً بالصيغة التي ترسلها دالة الخادم. */
function secretItem(name: string) {
  return {
    name,
    ciphertext: "\\x01",
    iv: `\\x${"00".repeat(12)}`,
    auth_tag: `\\x${"00".repeat(16)}`,
    key_version: 1,
    last4: "",
  };
}

/** مراجعة إعدادات البريد كما يرسلها النموذج: الخيار وإصدارا صفّي المزوّدين. */
interface Revision {
  option: string;
  resend: number | null;
  smtp: number | null;
}

/** يقرأ مراجعة إعدادات البريد الحالية للشركة، كما يبنيها الخادم للنموذج. */
async function liveRevision(client: PoolClient, companyId: string): Promise<Revision> {
  const { rows } = await client.query<Revision>(
    `select c.email_sending_option as option,
            (select secrets_version from public.provider_configs
              where company_id = c.id and provider = 'resend') as resend,
            (select secrets_version from public.provider_configs
              where company_id = c.id and provider = 'smtp') as smtp
       from public.companies c where c.id = $1`,
    [companyId],
  );
  return rows[0];
}

/**
 * يحفظ خيار البريد المعطى بالأسرار وحكم التدوير ومراجعة النموذج، بصفة خادم الشركة.
 *
 * `null` sends no revision at all, which the RPC must refuse.
 */
function saveOption(
  client: PoolClient,
  companyId: string,
  actorId: string,
  option: "platform" | "resend" | "smtp",
  names: string[],
  rotated: boolean,
  revision: Revision | null,
) {
  return runAsCompanyService(client, companyId, () =>
    client.query(
      `select public.save_company_email_settings($1, $2, '{}'::jsonb, $3::jsonb, $4, $5, $6::jsonb)`,
      [
        option,
        option === "platform" ? null : "billing@bayt.test",
        JSON.stringify(names.map(secretItem)),
        actorId,
        rotated,
        revision === null ? null : JSON.stringify(revision),
      ],
    ),
  );
}

/** يحفظ خيار Resend من نموذج بُني على المراجعة الحالية، كما يفعل مشرف لا ينافسه أحد. */
async function saveResend(
  client: PoolClient,
  companyId: string,
  actorId: string,
  names: string[],
  rotated: boolean,
) {
  const revision = await liveRevision(client, companyId);
  return saveOption(client, companyId, actorId, "resend", names, rotated, revision);
}

/** يقرأ ما سجّله صف Resend عن آخر تدوير لمفتاح الويب هوك. */
async function rotationOf(client: PoolClient, companyId: string) {
  const { rows } = await client.query<{
    secrets_version: number;
    previous: number | null;
    rotated_at: string | null;
  }>(
    `select secrets_version, webhook_previous_secret_version as previous,
            webhook_secret_rotated_at::text as rotated_at
       from public.provider_configs where company_id = $1 and provider = 'resend'`,
    [companyId],
  );
  return rows[0];
}

describe("save_company_email_settings records the previous webhook key (migration 344)", () => {
  test("moves the pointer only on a real rotation that supplies a webhook secret", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;

      // First setup: nothing to rotate away from, even if the flag is set.
      await saveResend(client, A.id, actor, ["api_key", "webhook_secret"], true);
      expect(await rotationOf(client, A.id)).toEqual({
        secrets_version: 1,
        previous: null,
        rotated_at: null,
      });

      await saveResend(client, A.id, actor, ["webhook_secret"], true);
      expect(await rotationOf(client, A.id)).toMatchObject({ secrets_version: 2, previous: 1 });

      // Pin a recognisable timestamp; within one transaction now() never moves.
      await client.query(
        `update public.provider_configs set webhook_secret_rotated_at = '2026-01-01T00:00:00Z'
          where company_id = $1 and provider = 'resend'`,
        [A.id],
      );
      const pinned = (await rotationOf(client, A.id)).rotated_at;

      // The flag without a webhook secret (API key only) is not a rotation.
      await saveResend(client, A.id, actor, ["api_key"], true);
      // A re-spelled webhook secret arrives with the flag false.
      await saveResend(client, A.id, actor, ["webhook_secret"], false);
      // A plain re-save copies everything forward.
      await saveResend(client, A.id, actor, [], false);

      expect(await rotationOf(client, A.id)).toEqual({
        secrets_version: 5,
        previous: 1,
        rotated_at: pinned,
      });
    });
  });
});

describe("save_company_email_settings refuses a stale form revision (migration 344)", () => {
  test("the second of two saves read at the same revision writes nothing", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;
      await saveResend(client, A.id, actor, ["api_key", "webhook_secret"], false);

      // Two admins both read Resend at version 1 and both supply the same new key.
      const loaded = await liveRevision(client, A.id);
      await saveOption(client, A.id, actor, "resend", ["webhook_secret"], true, loaded);
      const message = await captureRaise(client, () =>
        saveOption(client, A.id, actor, "resend", ["webhook_secret"], true, loaded),
      );

      expect(message).toContain("EMAIL_SETTINGS_CONFLICT");
      // The grace window still points at version 1, which holds the real previous key.
      expect(await rotationOf(client, A.id)).toMatchObject({ secrets_version: 2, previous: 1 });
    });
  });

  test("a first setup read before the row existed conflicts once another save created it", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;
      const loaded = await liveRevision(client, A.id);
      await saveOption(client, A.id, actor, "resend", ["api_key", "webhook_secret"], false, loaded);

      const message = await captureRaise(client, () =>
        saveOption(client, A.id, actor, "resend", ["api_key", "webhook_secret"], false, loaded),
      );
      expect(message).toContain("EMAIL_SETTINGS_CONFLICT");
      expect((await rotationOf(client, A.id)).secrets_version).toBe(1);
    });
  });

  test.each(["smtp", "platform"] as const)(
    "a stale %s form conflicts after another admin switched SMTP to Resend",
    async (staleOption) => {
      await withRollback(async (client) => {
        const { A } = await seedTwoCompanies(client);
        const actor = A.users.admin.id;
        const initial = await liveRevision(client, A.id);
        await saveOption(client, A.id, actor, "smtp", ["password"], false, initial);
        await saveOption(client, A.id, actor, "resend", ["api_key", "webhook_secret"], false, {
          ...initial,
          option: "smtp",
          smtp: 1,
        });
        const afterSwitch = await liveRevision(client, A.id);

        // Admin 2 still holds the form loaded while SMTP was active.
        const message = await captureRaise(client, () =>
          saveOption(client, A.id, actor, staleOption, [], false, {
            ...initial,
            option: "smtp",
            smtp: 1,
          }),
        );

        expect(message).toContain("EMAIL_SETTINGS_CONFLICT");
        expect(afterSwitch).toEqual({ option: "resend", resend: 1, smtp: 1 });
        expect(await liveRevision(client, A.id)).toEqual(afterSwitch);
      });
    },
  );

  test("a save that sends no revision is refused", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const actor = A.users.admin.id;

      const message = await captureRaise(client, () =>
        saveOption(client, A.id, actor, "platform", [], false, null),
      );

      expect(message).toContain("EMAIL_SETTINGS_CONFLICT");
    });
  });
});
