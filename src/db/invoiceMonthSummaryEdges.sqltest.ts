import { afterAll, describe, test } from "vitest";

import {
  addUnitToProperty,
  expectMonths,
  insertInvoice,
  insertItem,
  seedPropertyWithUnit,
  summary,
} from "@/db/invoiceMonthSummaryTestHelpers";
import { closePool, seedContract, withRollback } from "@/db/testDb";

afterAll(closePool);

describe("get_invoice_month_summary membership and zero-sum rent (FR-A2, FR-A3)", () => {
  test("split overdue, partially paid invoice across two units in one property counts each property once", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "X");
      const propXUnit2 = await addUnitToProperty(client, fx.companyId, propX.propertyId, "X2");
      const propY = await seedPropertyWithUnit(client, fx.companyId, "Y");

      // Spec 003 US1 scenario 1: rent 100 (unit X1) + 200 (unit X2) in X, 200 in Y;
      // total 500, paid 250, balance 250, overdue.
      // Grouping by u.property_id (not ii.unit_id) counts X once with share 300/500 = 0.6.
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
        unitId: propXUnit2,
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

  test("paid, cancelled and waived invoices are included in property count and money with zero overdue", async () => {
    await withRollback(async (client) => {
      const fx = await seedContract(client, { startDate: "2031-01-01", endDate: "2031-12-31" });
      const propX = await seedPropertyWithUnit(client, fx.companyId, "STX");
      const propY = await seedPropertyWithUnit(client, fx.companyId, "STY");

      // Hand calculation for month 11 (FR-A1: only state='overdue' adds to overdue):
      // 1) paid: total=100, paid=100, bal=0; rent 100 in X, 100 in Y (share X=1/2, Y=1/2)
      //    -> X: (50, 50, 0), Y: (50, 50, 0)
      const invPaid = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fx.tenantId,
        contractId: fx.contractId,
        unitId: null,
        year: 2031,
        month: 11,
        total: 100,
        paid: 100,
        state: "paid",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invPaid,
        line: 1,
        unitId: propX.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invPaid,
        line: 2,
        unitId: propY.unitId,
        amount: 100,
      });

      // 2) cancelled: total=200, paid=20, bal=180; rent 200 in X only (share X=1, Y=0)
      //    -> X: (200, 20, 180), Y: not touched
      const fxCancelled = await seedContract(client, {
        companyId: fx.companyId,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      const invCancelled = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fxCancelled.tenantId,
        contractId: fxCancelled.contractId,
        unitId: null,
        year: 2031,
        month: 11,
        total: 200,
        paid: 20,
        state: "cancelled",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invCancelled,
        line: 1,
        unitId: propX.unitId,
        amount: 200,
      });

      // 3) waived: total=120, paid=0, bal=120; rent 100 in X, 200 in Y (share X=1/3, Y=2/3)
      //    -> X: (40, 0, 40), Y: (80, 0, 80)
      const fxWaived = await seedContract(client, {
        companyId: fx.companyId,
        startDate: "2031-01-01",
        endDate: "2031-12-31",
      });
      const invWaived = await insertInvoice(client, {
        companyId: fx.companyId,
        tenantId: fxWaived.tenantId,
        contractId: fxWaived.contractId,
        unitId: null,
        year: 2031,
        month: 11,
        total: 120,
        paid: 0,
        state: "waived",
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invWaived,
        line: 1,
        unitId: propX.unitId,
        amount: 100,
      });
      await insertItem(client, {
        companyId: fx.companyId,
        invoiceId: invWaived,
        line: 2,
        unitId: propY.unitId,
        amount: 200,
      });

      // Totals:
      //   X: count=3, total=50+200+40=290, paid=50+20+0=70, outstanding=0+180+40=220, overdue=0
      //   Y: count=2, total=50+80=130,     paid=50+0=50,    outstanding=0+80=80,      overdue=0
      //   NULL: count=3, total=100+200+120=420, paid=100+20+0=120, outstanding=0+180+120=300, overdue=0
      expectMonths(await summary(client, 2031, propX.propertyId), {
        11: { count: 3, total: 290, paid: 70, outstanding: 220, overdue: 0 },
      });
      expectMonths(await summary(client, 2031, propY.propertyId), {
        11: { count: 2, total: 130, paid: 50, outstanding: 80, overdue: 0 },
      });
      expectMonths(await summary(client, 2031, null), {
        11: { count: 3, total: 420, paid: 120, outstanding: 300, overdue: 0 },
      });
    });
  });
});
