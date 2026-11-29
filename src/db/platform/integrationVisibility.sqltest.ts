import { afterAll, describe, expect, test } from "vitest";

import { actAs, actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";
import {
  actAsCompanyService,
  actAsCompanyUser,
  seedTwoCompanies,
} from "@/db/isolation/twoCompanies";

afterAll(closePool);

/**
 * يختبر جدول `platform_integrations` ودوال إظهار وإخفاء التكاملات وسجل التدقيق في قاعدة البيانات.
 */
describe("platform integration visibility (migration 354)", () => {
  test("forbids authenticated and company_service from selecting or updating platform_integrations", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAsCompanyUser(client, fixture.A.users.admin);
      const staffReadErr = await captureRaise(client, () =>
        client.query("select * from public.platform_integrations"),
      );
      expect(staffReadErr).toBeTruthy();

      const staffWriteErr = await captureRaise(client, () =>
        client.query("update public.platform_integrations set visible = false where key = 'gmail'"),
      );
      expect(staffWriteErr).toBeTruthy();

      await actAsCompanyService(client, fixture.A.id);
      const serviceReadErr = await captureRaise(client, () =>
        client.query("select * from public.platform_integrations"),
      );
      expect(serviceReadErr).toBeTruthy();

      const serviceWriteErr = await captureRaise(client, () =>
        client.query("update public.platform_integrations set visible = false where key = 'gmail'"),
      );
      expect(serviceWriteErr).toBeTruthy();
    });
  });

  test("forbids anon from executing integration_visible or integration_visibility", async () => {
    await withRollback(async (client) => {
      await actAs(client, "anon");
      const visibleErr = await captureRaise(client, () =>
        client.query("select public.integration_visible('gmail')"),
      );
      expect(visibleErr).toBeTruthy();

      const listErr = await captureRaise(client, () =>
        client.query("select * from public.integration_visibility()"),
      );
      expect(listErr).toBeTruthy();
    });
  });

  test("integration_visible and integration_visibility are callable by authenticated and fail closed", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAsCompanyUser(client, fixture.A.users.admin);
      const { rows: defaultRes } = await client.query<{ visible: boolean }>(
        "select public.integration_visible('gmail') as visible",
      );
      expect(defaultRes[0].visible).toBe(true);

      const { rows: unknownRes } = await client.query<{ visible: boolean }>(
        "select public.integration_visible('nonexistent_key') as visible",
      );
      expect(unknownRes[0].visible).toBe(false);

      const { rows: listRes } = await client.query<{ key: string; visible: boolean }>(
        "select key, visible from public.integration_visibility()",
      );
      expect(listRes.length).toBe(10);
      expect(listRes.every((row) => row.visible === true)).toBe(true);

      await actAs(client, "service_role");
      await client.query("select public.platform_set_integration_visibility('gmail', false, $1)", [
        fixture.A.users.admin.id,
      ]);

      await actAsCompanyUser(client, fixture.A.users.admin);
      const { rows: hiddenRes } = await client.query<{ visible: boolean }>(
        "select public.integration_visible('gmail') as visible",
      );
      expect(hiddenRes[0].visible).toBe(false);
    });
  });

  test("platform_set_integration_visibility is service_role only, audits changes once, and skips no-ops", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAsCompanyUser(client, fixture.A.users.admin);
      const staffExecErr = await captureRaise(client, () =>
        client.query("select public.platform_set_integration_visibility('gmail', false, $1)", [
          fixture.A.users.admin.id,
        ]),
      );
      expect(staffExecErr).toBeTruthy();

      await actAsCompanyService(client, fixture.A.id);
      const serviceExecErr = await captureRaise(client, () =>
        client.query("select public.platform_set_integration_visibility('gmail', false, $1)", [
          fixture.A.users.admin.id,
        ]),
      );
      expect(serviceExecErr).toBeTruthy();

      await actAs(client, "service_role");

      // No-op (gmail starts true) writes no audit row.
      await client.query("select public.platform_set_integration_visibility('gmail', true, $1)", [
        fixture.A.users.admin.id,
      ]);
      await actAsSuperuser(client);
      const { rows: noopAudits } = await client.query(
        `select id from public.platform_audit_log
          where action = 'integration.visibility.update' and entity_id = 'gmail'`,
      );
      expect(noopAudits.length).toBe(0);

      // Real change writes exactly one audit row with before/after.
      await actAs(client, "service_role");
      await client.query("select public.platform_set_integration_visibility('gmail', false, $1)", [
        fixture.A.users.admin.id,
      ]);
      await actAsSuperuser(client);
      const { rows: audits } = await client.query<{
        action: string;
        entity: string;
        entity_id: string;
        before: { key: string; visible: boolean };
        after: { key: string; visible: boolean };
      }>(
        `select action, entity, entity_id, before, after
           from public.platform_audit_log
          where action = 'integration.visibility.update' and entity_id = 'gmail'`,
      );
      expect(audits.length).toBe(1);
      expect(audits[0]).toMatchObject({
        action: "integration.visibility.update",
        entity: "integration",
        entity_id: "gmail",
        before: { key: "gmail", visible: true },
        after: { key: "gmail", visible: false },
      });

      // Unknown key raises INTEGRATION_UNKNOWN.
      await actAs(client, "service_role");
      const unknownErr = await captureRaise(client, () =>
        client.query("select public.platform_set_integration_visibility('bad_key', false, $1)", [
          fixture.A.users.admin.id,
        ]),
      );
      expect(unknownErr).toMatch(/INTEGRATION_UNKNOWN/);
    });
  });

  test("hiding an integration leaves company config rows untouched", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAsCompanyService(client, fixture.A.id);
      await client.query(
        `insert into public.gateway_connections (company_id, provider, mode)
         values ($1, 'myfatoorah', 'test')`,
        [fixture.A.id],
      );

      await actAs(client, "service_role");
      await client.query(
        "select public.platform_set_integration_visibility('myfatoorah', false, $1)",
        [fixture.A.users.admin.id],
      );

      await actAsCompanyService(client, fixture.A.id);
      const { rows } = await client.query<{ provider: string }>(
        "select provider from public.gateway_connections where company_id = $1",
        [fixture.A.id],
      );
      expect(rows).toEqual([{ provider: "myfatoorah" }]);

      await actAs(client, "service_role");
      await client.query(
        "select public.platform_set_integration_visibility('myfatoorah', true, $1)",
        [fixture.A.users.admin.id],
      );

      await actAsCompanyService(client, fixture.A.id);
      const { rows: rowsAfterShow } = await client.query<{ provider: string }>(
        "select provider from public.gateway_connections where company_id = $1",
        [fixture.A.id],
      );
      expect(rowsAfterShow).toEqual([{ provider: "myfatoorah" }]);

      await actAsCompanyUser(client, fixture.A.users.admin);
      const { rows: visibleAfterShow } = await client.query<{ visible: boolean }>(
        "select public.integration_visible('myfatoorah') as visible",
      );
      expect(visibleAfterShow[0].visible).toBe(true);
    });
  });

  test("provider_configs trigger refuses edits to hidden integrations, allows disabling, and exempts service_role", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAsCompanyService(client, fixture.A.id);
      await client.query(
        `insert into public.provider_configs (company_id, provider, is_enabled, config)
         values ($1, 'twilio', true, '{"account_sid":"AC1"}'::jsonb)
         on conflict (company_id, provider)
         do update set is_enabled = excluded.is_enabled, config = excluded.config`,
        [fixture.A.id],
      );

      await actAs(client, "service_role");
      await client.query("select public.platform_set_integration_visibility('twilio', false, $1)", [
        fixture.A.users.admin.id,
      ]);

      // (a) Staff and company_service updates enabling or editing a hidden integration raise INTEGRATION_HIDDEN.
      await actAsCompanyUser(client, fixture.A.users.admin);
      const staffEditErr = await captureRaise(client, () =>
        client.query(
          `update public.provider_configs
              set config = '{"account_sid":"AC2"}'::jsonb
            where company_id = $1 and provider = 'twilio'`,
          [fixture.A.id],
        ),
      );
      expect(staffEditErr).toMatch(/INTEGRATION_HIDDEN/);

      await actAsCompanyService(client, fixture.A.id);
      const serviceEditErr = await captureRaise(client, () =>
        client.query(
          `update public.provider_configs
              set config = '{"account_sid":"AC2"}'::jsonb
            where company_id = $1 and provider = 'twilio'`,
          [fixture.A.id],
        ),
      );
      expect(serviceEditErr).toMatch(/INTEGRATION_HIDDEN/);

      // (b) Disabling only (is_enabled = false with config and from_* unchanged) succeeds while hidden.
      await actAsCompanyUser(client, fixture.A.users.admin);
      await client.query(
        `update public.provider_configs
            set is_enabled = false
          where company_id = $1 and provider = 'twilio'`,
        [fixture.A.id],
      );
      const { rows: disabledRows } = await client.query<{ is_enabled: boolean }>(
        `select is_enabled from public.provider_configs
          where company_id = $1 and provider = 'twilio'`,
        [fixture.A.id],
      );
      expect(disabledRows).toEqual([{ is_enabled: false }]);

      // Re-enabling while still hidden raises INTEGRATION_HIDDEN.
      const reenableErr = await captureRaise(client, () =>
        client.query(
          `update public.provider_configs
              set is_enabled = true
            where company_id = $1 and provider = 'twilio'`,
          [fixture.A.id],
        ),
      );
      expect(reenableErr).toMatch(/INTEGRATION_HIDDEN/);

      // (d) service_role write while hidden succeeds.
      await actAs(client, "service_role");
      await client.query(
        `update public.provider_configs
            set config = '{"account_sid":"AC_PLATFORM"}'::jsonb
          where company_id = $1 and provider = 'twilio'`,
        [fixture.A.id],
      );

      // (c) Making twilio visible again allows the company edit to succeed.
      await client.query("select public.platform_set_integration_visibility('twilio', true, $1)", [
        fixture.A.users.admin.id,
      ]);

      await actAsCompanyUser(client, fixture.A.users.admin);
      await client.query(
        `update public.provider_configs
            set is_enabled = true, config = '{"account_sid":"AC2"}'::jsonb
          where company_id = $1 and provider = 'twilio'`,
        [fixture.A.id],
      );
      const { rows: updatedRows } = await client.query<{
        is_enabled: boolean;
        config: { account_sid: string };
      }>(
        `select is_enabled, config from public.provider_configs
          where company_id = $1 and provider = 'twilio'`,
        [fixture.A.id],
      );
      expect(updatedRows).toEqual([{ is_enabled: true, config: { account_sid: "AC2" } }]);
    });
  });

  test("resumes eligible integration_hidden notifications within 72h when shown and records count in audit", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAs(client, "service_role");
      await client.query(
        `update public.companies set email_sending_option = 'resend' where id = $1`,
        [fixture.A.id],
      );
      await client.query(
        "select public.platform_set_integration_visibility('email_resend', false, $1)",
        [fixture.A.users.admin.id],
      );

      // 1) Eligible: inside 72h window, skip_reason = 'integration_hidden', email channel.
      const {
        rows: [eligibleRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, skip_reason, failure_reason, created_at)
         values
           ($1, 'due_reminder', 'email', 'skipped', 'integration_hidden', 'Email paused: INTEGRATION_HIDDEN', now() - interval '1 hour')
         returning id`,
        [fixture.A.id],
      );

      // 2) Stale: outside 72h window -> stays skipped.
      const {
        rows: [staleRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, skip_reason, failure_reason, created_at)
         values
           ($1, 'due_reminder', 'email', 'skipped', 'integration_hidden', 'Email paused: INTEGRATION_HIDDEN', now() - interval '73 hours')
         returning id`,
        [fixture.A.id],
      );

      // 3) Other skip_reason: untouched.
      const {
        rows: [otherReasonRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, skip_reason, failure_reason, created_at)
         values
           ($1, 'due_reminder', 'email', 'skipped', 'company_suspended', 'Company suspended', now() - interval '1 hour')
         returning id`,
        [fixture.A.id],
      );

      await client.query(
        "select public.platform_set_integration_visibility('email_resend', true, $1)",
        [fixture.A.users.admin.id],
      );

      await actAsSuperuser(client);
      const { rows: afterRows } = await client.query<{
        id: string;
        state: string;
        skip_reason: string | null;
        failure_reason: string | null;
      }>(
        `select id, state::text as state, skip_reason, failure_reason
           from public.notifications
          where id = any($1::uuid[])`,
        [[eligibleRow.id, staleRow.id, otherReasonRow.id]],
      );
      const byId = new Map(afterRows.map((r) => [r.id, r]));

      expect(byId.get(eligibleRow.id)).toEqual({
        id: eligibleRow.id,
        state: "queued",
        skip_reason: null,
        failure_reason: null,
      });
      expect(byId.get(staleRow.id)).toMatchObject({
        id: staleRow.id,
        state: "skipped",
        skip_reason: "integration_hidden",
      });
      expect(byId.get(otherReasonRow.id)).toMatchObject({
        id: otherReasonRow.id,
        state: "skipped",
        skip_reason: "company_suspended",
      });

      const { rows: showAudits } = await client.query<{
        after: { key: string; visible: boolean; resumed_notifications: number };
      }>(
        `select after
           from public.platform_audit_log
          where action = 'integration.visibility.update'
            and entity_id = 'email_resend'
            and (after->>'visible')::boolean = true`,
      );
      expect(showAudits.length).toBe(1);
      expect(showAudits[0].after).toEqual({
        key: "email_resend",
        visible: true,
        resumed_notifications: 1,
      });
    });
  });

  test("resumes split child email row without touching sent parent, and holds both-paused row until both integrations are visible", async () => {
    await withRollback(async (client) => {
      const fixture = await seedTwoCompanies(client);

      await actAs(client, "service_role");
      await client.query(
        `update public.companies set email_sending_option = 'resend' where id = $1`,
        [fixture.A.id],
      );
      await client.query(
        `insert into public.provider_configs (company_id, provider, is_enabled, config)
         values ($1, 'twilio', true, '{"account_sid":"AC1"}'::jsonb)`,
        [fixture.A.id],
      );
      await client.query(
        "select public.platform_set_integration_visibility('email_resend', false, $1)",
        [fixture.A.users.admin.id],
      );
      await client.query("select public.platform_set_integration_visibility('twilio', false, $1)", [
        fixture.A.users.admin.id,
      ]);

      // Parent sent on WhatsApp, child email split and paused.
      const {
        rows: [parentRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, provider, provider_message_id, sent_at, created_at)
         values
           ($1, 'receipt', 'both', 'sent', 'twilio', 'SM1', now() - interval '1 hour', now() - interval '1 hour')
         returning id`,
        [fixture.A.id],
      );
      const {
        rows: [childRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, skip_reason, failure_reason, payload, created_at)
         values
           ($1, 'receipt', 'email', 'skipped', 'integration_hidden', 'Email paused: INTEGRATION_HIDDEN',
            jsonb_build_object('split_from_notification_id', $2::text), now() - interval '1 hour')
         returning id`,
        [fixture.A.id, parentRow.id],
      );

      // Both-paused row: must NOT resume until BOTH email_resend and twilio are visible.
      const {
        rows: [bothPausedRow],
      } = await client.query<{ id: string }>(
        `insert into public.notifications
           (company_id, type, channel, state, skip_reason, failure_reason, created_at)
         values
           ($1, 'receipt', 'both', 'skipped', 'integration_hidden', 'Both paused', now() - interval '1 hour')
         returning id`,
        [fixture.A.id],
      );

      // Show only email_resend: childRow resumes, parentRow stays sent, bothPausedRow stays skipped.
      await client.query(
        "select public.platform_set_integration_visibility('email_resend', true, $1)",
        [fixture.A.users.admin.id],
      );

      await actAsSuperuser(client);
      const { rows: afterEmailShow } = await client.query<{
        id: string;
        state: string;
        skip_reason: string | null;
        provider: string | null;
      }>(
        `select id, state::text as state, skip_reason, provider::text as provider
           from public.notifications
          where id = any($1::uuid[])`,
        [[parentRow.id, childRow.id, bothPausedRow.id]],
      );
      const firstMap = new Map(afterEmailShow.map((r) => [r.id, r]));

      expect(firstMap.get(childRow.id)).toMatchObject({
        state: "queued",
        skip_reason: null,
      });
      expect(firstMap.get(parentRow.id)).toMatchObject({
        state: "sent",
        provider: "twilio",
      });
      expect(firstMap.get(bothPausedRow.id)).toMatchObject({
        state: "skipped",
        skip_reason: "integration_hidden",
      });

      // Now show twilio too: bothPausedRow resumes.
      await actAs(client, "service_role");
      await client.query("select public.platform_set_integration_visibility('twilio', true, $1)", [
        fixture.A.users.admin.id,
      ]);

      await actAsSuperuser(client);
      const {
        rows: [bothAfterTwilio],
      } = await client.query<{ state: string; skip_reason: string | null }>(
        `select state::text as state, skip_reason
           from public.notifications
          where id = $1`,
        [bothPausedRow.id],
      );
      expect(bothAfterTwilio).toEqual({ state: "queued", skip_reason: null });
    });
  });
});
