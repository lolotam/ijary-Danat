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

describe("get_invoice_month_summary membership and zero-sum rent (FR-A2, FR-A3)", () => {
  test("split overdue and paid invoice with multiple lines on one property counts each property once", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "X");
      const propY = await seedPropertyWithUnit(client, fx.companyId, "Y");

      // Spec 003 US1 scenario 1: rent 100 + 200 in X, 200 in Y; total 500, paid 250, balance 250, overdue.
      const invoiceId = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 3,
        total: 500,
        paid: 250,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 1,
        unitId: propX.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 2,
        unitId: propX.unitId,
        amount: 200,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 3,
        unitId: propY.unitId,
        amount: 200,
      });

      expectMonths(await summary(client, 2031, propX.propertyId), {
        3: { count: 1, total: 300, paid: 150, outstanding: 150, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propY.propertyId), {
        3: { count: 1, total: 200, paid: 100, outstanding: 100, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, null), {
        3: { count: 1, total: 500, paid: 250, outstanding: 250, overdue: 1 },
      });
    });
  });

  test("concession, extra-charge and unitless lines never establish membership or enter rent sums", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "X");
      const propY = await seedPropertyWithUnit(client, fx.companyId, "Y");
      const propExcluded = await seedPropertyWithUnit(client, fx.companyId, "EX");

      // Qualifying rent: 300 in X, 100 in Y (total 400 -> 0.75 / 0.25 share).
      // Header amounts intentionally reflect the non-rent lines (total 440, paid 220, balance 220).
      const invoiceId = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 4,
        total: 440,
        paid: 220,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 1,
        unitId: propX.unitId,
        amount: 300,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 2,
        unitId: propY.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 3,
        unitId: propExcluded.unitId,
        amount: 90,
        isExtraCharge: true,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 4,
        unitId: propExcluded.unitId,
        amount: -50,
        isConcession: true,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 5,
        unitId: null,
        amount: 500,
      });

      expectMonths(await summary(client, 2031, propX.propertyId), {
        4: { count: 1, total: 330, paid: 165, outstanding: 165, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propY.propertyId), {
        4: { count: 1, total: 110, paid: 55, outstanding: 55, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propExcluded.propertyId), {});
    });
  });

  test("zero-sum rent distinguishes a touched property from an untouched property", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propZero = await seedPropertyWithUnit(client, fx.companyId, "Z0");
      const propCancelA = await seedPropertyWithUnit(client, fx.companyId, "CA");
      const propCancelB = await seedPropertyWithUnit(client, fx.companyId, "CB");
      const propUntouched = await seedPropertyWithUnit(client, fx.companyId, "NO");

      // Invoice 1: single zero-value rent line on propZero (overdue).
      const invZero = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 5,
        total: 80,
        paid: 20,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invZero,
        line: 1,
        unitId: propZero.unitId,
        amount: 0,
      });

      // Invoice 2: cancelling rent (+100 on propCancelA, -100 on propCancelB) sums to zero.
      const invCancel = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 6,
        total: 50,
        paid: 10,
        state: "overdue",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invCancel,
        line: 1,
        unitId: propCancelA.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invCancel,
        line: 2,
        unitId: propCancelB.unitId,
        amount: -100,
      });

      // Touched properties keep count and overdue with zero money; untouched stays all zeros.
      expectMonths(await summary(client, 2031, propZero.propertyId), {
        5: { count: 1, total: 0, paid: 0, outstanding: 0, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propCancelA.propertyId), {
        6: { count: 1, total: 0, paid: 0, outstanding: 0, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propCancelB.propertyId), {
        6: { count: 1, total: 0, paid: 0, outstanding: 0, overdue: 1 },
      });
      expectMonths(await summary(client, 2031, propUntouched.propertyId), {});

      // NULL branch still reports whole header amounts for both invoices.
      expectMonths(await summary(client, 2031, null), {
        5: { count: 1, total: 80, paid: 20, outstanding: 60, overdue: 1 },
        6: { count: 1, total: 50, paid: 10, outstanding: 40, overdue: 1 },
      });
    });
  });

  test("same-property cancelling rent (+100 and -100) still touches once with zero money", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "SC");
      const invoiceId = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 7,
        total: 120,
        paid: 0,
        state: "due",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 1,
        unitId: propX.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId,
        line: 2,
        unitId: propX.unitId,
        amount: -100,
      });

      expectMonths(await summary(client, 2031, propX.propertyId), {
        7: { count: 1, total: 0, paid: 0, outstanding: 0, overdue: 0 },
      });
    });
  });

  test("invoice with no qualifying rent touches no property while NULL branch counts it", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "NQ");

      const invEmpty = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 8,
        total: 75,
        paid: 25,
        state: "overdue",
      });
      // Only a unitless line and an extra charge: neither qualifies.
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invEmpty,
        line: 1,
        unitId: null,
        amount: 50,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invEmpty,
        line: 2,
        unitId: propX.unitId,
        amount: 25,
        isExtraCharge: true,
      });

      expectMonths(await summary(client, 2031, propX.propertyId), {});
      expectMonths(await summary(client, 2031, null), {
        8: { count: 1, total: 75, paid: 25, outstanding: 50, overdue: 1 },
      });
    });
  });
});
