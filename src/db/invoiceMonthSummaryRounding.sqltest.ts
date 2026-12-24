import { afterAll, describe, test } from "vitest";

import {
  expectMonths,
  insertInvoice,
  insertItem,
  seedPropertyWithUnit,
  summary,
} from "@/db/invoiceMonthSummaryTestHelpers";
import { closePool, seedContract, withRollback } from "@/db/testDb";

afterAll(closePool);

describe("get_invoice_month_summary rounding, empty year and NULL parity (FR-A1, FR-A4, FR-A5)", () => {
  test("three one-third shares in one month round once after summing across total, paid and balance", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "RX");
      const propY = await seedPropertyWithUnit(client, fx.companyId, "RY");

      // Each invoice has share 1/3 for X, header total = 2, paid = 1, balance = 1.
      // Rounding each invoice first gives 3*0.667=2.001, 3*0.333=0.999, 3*0.333=0.999.
      // Summing unrounded shares first gives 2.000, 1.000, 1.000.
      for (let i = 0; i < 3; i += 1) {
        const contractFx = await seedContract(client, {
          companyId: fx.companyId,
          startDate: "2031-01-01",
          endDate: "2031-12-31",
        });
        const invoiceId = await insertInvoice(client, {
          companyId: fx.companyId,
          tenantId: contractFx.tenantId,
          contractId: contractFx.contractId,
          unitId: null,
          year: 2031,
          month: 9,
          total: 2,
          paid: 1,
          state: "partially_paid",
        });
        await insertItem(client, {
          companyId: fx.companyId,
          invoiceId,
          line: 1,
          unitId: propX.unitId,
          amount: 1,
        });
        await insertItem(client, {
          companyId: fx.companyId,
          invoiceId,
          line: 2,
          unitId: propY.unitId,
          amount: 2,
        });
      }

      expectMonths(await summary(client, 2031, propX.propertyId), {
        9: { count: 3, total: 2, paid: 1, outstanding: 1, overdue: 0 },
      });
      expectMonths(await summary(client, 2031, propY.propertyId), {
        9: { count: 3, total: 4, paid: 2, outstanding: 2, overdue: 0 },
      });
    });
  });

  test("empty year returns twelve zero rows for both NULL and property filters", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: fx.unitId,
        year: 2031,
        month: 1,
        total: 300,
        paid: 0,
        state: "overdue",
      });

      expectMonths(await summary(client, 2032, null), {});
      expectMonths(await summary(client, 2032, fx.propertyId), {});
    });
  });

  test("NULL property parity sums whole invoices across mixed states and ignores other years", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "PX");

      const invOverdue = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 10,
        total: 100.125,
        paid: 40.025,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invOverdue,
        line: 1,
        unitId: propX.unitId,
        amount: 0,
      });

      const fxPaid = await seedContract(client, {
        companyId: fx.companyId,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fxPaid.tenantId,
        contractId: fxPaid.contractId,
        unitId: null,
        year: 2031,
        month: 10,
        total: 200.375,
        paid: 200.375,
        state: "paid",
      });

      const fxDue = await seedContract(client, {
        companyId: fx.companyId,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fxDue.tenantId,
        contractId: fxDue.contractId,
        unitId: null,
        year: 2031,
        month: 10,
        total: 50.5,
        paid: 10.1,
        state: "due",
      });

      // Different year must be excluded from 2031.
      await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: fx.unitId,
        year: 2030,
        month: 10,
        total: 999,
        paid: 0,
        state: "overdue",
      });

      // Independent hand total for Oct 2031:
      // count=3, total=100.125+200.375+50.500=351.000, paid=40.025+200.375+10.100=250.500,
      // outstanding=351.000-250.500=100.500, overdue=1.
      expectMonths(await summary(client, 2031, null), {
        10: { count: 3, total: 351, paid: 250.5, outstanding: 100.5, overdue: 1 },
      });
    });
  });
});
