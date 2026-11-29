import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { runAsCompanyService, runAsUser, seedTwoCompanies } from "@/db/isolation/twoCompanies";
import { actAsSuperuser, captureRaise, closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يدرج صف اتصال واتساب للشركة المحددة ويعيد معرّفه.
 */
async function seedWhatsappConnection(
  client: PoolClient,
  companyId: string,
  opts: {
    method: "evolution_qr" | "cloud_api" | "cloud_coexistence";
    isActive?: boolean;
    status?: "disconnected" | "pairing" | "connected" | "error";
    phoneNumberId?: string | null;
  },
): Promise<string> {
  await actAsSuperuser(client);
  const { rows } = await client.query<{ id: string }>(
    `insert into public.whatsapp_connections (
       company_id, method, is_active, status, phone_number_id
     ) values ($1, $2, $3, $4, $5)
     returning id`,
    [
      companyId,
      opts.method,
      opts.isActive ?? false,
      opts.status ?? "connected",
      opts.phoneNumberId ?? null,
    ],
  );
  return rows[0].id;
}

/**
 * يقرأ حالة `is_active` لكل صفوف `whatsapp_connections` الخاصة بالشركة مرتبةً بالطريقة.
 */
async function readActiveMap(
  client: PoolClient,
  companyId: string,
): Promise<Record<string, boolean>> {
  await actAsSuperuser(client);
  const { rows } = await client.query<{ method: string; is_active: boolean }>(
    `select method, is_active
       from public.whatsapp_connections
      where company_id = $1`,
    [companyId],
  );
  return Object.fromEntries(rows.map((r) => [r.method, r.is_active]));
}

describe("switch_active_whatsapp_connection", () => {
  test("switches cloud->cloud row atomically as company_service", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const coexId = await seedWhatsappConnection(client, A.id, {
        method: "cloud_coexistence",
        isActive: true,
        phoneNumberId: "pn-coex-1",
      });
      const cloudId = await seedWhatsappConnection(client, A.id, {
        method: "cloud_api",
        isActive: false,
        phoneNumberId: "pn-cloud-1",
      });

      const switched = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ id: string; method: string; is_active: boolean }>(
          `select id, method, is_active
             from public.switch_active_whatsapp_connection($1, false)`,
          [cloudId],
        );
        return rows[0];
      });

      expect(switched).toEqual({
        id: cloudId,
        method: "cloud_api",
        is_active: true,
      });
      expect(await readActiveMap(client, A.id)).toEqual({
        cloud_coexistence: false,
        cloud_api: true,
      });
      expect(coexId).not.toBe(cloudId);
    });
  });

  test("fails with WHATSAPP_ACTIVE_METHOD_CHANGED and keeps evolution_qr active when flag is false", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await seedWhatsappConnection(client, A.id, {
        method: "evolution_qr",
        isActive: true,
      });
      const cloudId = await seedWhatsappConnection(client, A.id, {
        method: "cloud_api",
        isActive: false,
        phoneNumberId: "pn-cloud-2",
      });

      const err = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () =>
          client.query(`select * from public.switch_active_whatsapp_connection($1, false)`, [
            cloudId,
          ]),
        ),
      );

      expect(err).toMatch(/^WHATSAPP_ACTIVE_METHOD_CHANGED/);
      expect(await readActiveMap(client, A.id)).toEqual({
        evolution_qr: true,
        cloud_api: false,
      });
    });
  });

  test("replaces active evolution_qr when flag is true", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      await seedWhatsappConnection(client, A.id, {
        method: "evolution_qr",
        isActive: true,
      });
      const cloudId = await seedWhatsappConnection(client, A.id, {
        method: "cloud_api",
        isActive: false,
        phoneNumberId: "pn-cloud-3",
      });

      const switched = await runAsCompanyService(client, A.id, async () => {
        const { rows } = await client.query<{ id: string; method: string; is_active: boolean }>(
          `select id, method, is_active
             from public.switch_active_whatsapp_connection($1, true)`,
          [cloudId],
        );
        return rows[0];
      });

      expect(switched).toEqual({
        id: cloudId,
        method: "cloud_api",
        is_active: true,
      });
      expect(await readActiveMap(client, A.id)).toEqual({
        evolution_qr: false,
        cloud_api: true,
      });
    });
  });

  test("raises WHATSAPP_CONNECTION_NOT_FOUND and changes nothing for another company's row", async () => {
    await withRollback(async (client) => {
      const { A, B } = await seedTwoCompanies(client);
      await seedWhatsappConnection(client, A.id, {
        method: "cloud_coexistence",
        isActive: true,
        phoneNumberId: "pn-a-1",
      });
      const otherCloudId = await seedWhatsappConnection(client, B.id, {
        method: "cloud_api",
        isActive: false,
        phoneNumberId: "pn-b-1",
      });

      const err = await runAsCompanyService(client, A.id, () =>
        captureRaise(client, () =>
          client.query(`select * from public.switch_active_whatsapp_connection($1, true)`, [
            otherCloudId,
          ]),
        ),
      );

      expect(err).toContain("WHATSAPP_CONNECTION_NOT_FOUND");
      expect(await readActiveMap(client, A.id)).toEqual({
        cloud_coexistence: true,
      });
      expect(await readActiveMap(client, B.id)).toEqual({
        cloud_api: false,
      });
    });
  });

  test("authenticated role cannot execute switch_active_whatsapp_connection", async () => {
    await withRollback(async (client) => {
      const { A } = await seedTwoCompanies(client);
      const cloudId = await seedWhatsappConnection(client, A.id, {
        method: "cloud_api",
        isActive: false,
        phoneNumberId: "pn-auth-1",
      });

      const err = await runAsUser(client, A.users.admin, () =>
        captureRaise(client, () =>
          client.query(`select * from public.switch_active_whatsapp_connection($1, true)`, [
            cloudId,
          ]),
        ),
      );

      expect(err).toMatch(/permission denied/i);
    });
  });
});
