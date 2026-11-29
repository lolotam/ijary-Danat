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
});
