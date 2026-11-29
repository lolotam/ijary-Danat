import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callerRpc: vi.fn(),
  getRequest: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  storageFrom: vi.fn(),
  serviceStorage: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mocks.getRequest }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc, storage: { from: mocks.storageFrom } },
  createServiceStorageClient: mocks.serviceStorage,
}));

import {
  COMPANY_LIFECYCLE_FAILED,
  platformArchiveCompany,
  platformCancelCompanyDeletion,
  platformGetCompanyDeletion,
  platformRestoreCompany,
} from "./companyLifecycle";
import { ADMIN_ID, BEGUN, COMPANY_ID, NOW, lifecycleFakes } from "./companyLifecycle.testkit";

const { primeSignedInAdmin, installRpc, installCompanyRow } = lifecycleFakes(mocks);

/** عدّادات شركة فارغة كما تعيدها `company_delete_blockers`. */
const SQL_NO_BLOCKERS = {
  contracts: 0,
  invoices: 0,
  concession_invoices: 0,
  payments: 0,
  payment_requests: 0,
  expenses: 0,
  salaries: 0,
  renter_history: 0,
};

/** صف شركة موقوفة لم يبدأ حذفها. */
const SUSPENDED_COMPANY = { status: "suspended", deletion_started_at: null };

describe("the platform company lifecycle operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    primeSignedInAdmin();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("platformArchiveCompany", () => {
    it("refuses an archive without a reason and calls nothing", async () => {
      installRpc({});

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "   " }),
      ).rejects.toThrow();
      expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it("archives through the audited database function and writes no table itself", async () => {
      installRpc({
        platform_archive_company: {
          data: { company_id: COMPANY_ID, status: "suspended", archived_at: NOW },
          error: null,
        },
      });

      const result = await platformArchiveCompany({
        companyId: COMPANY_ID,
        reason: " انتهى التعاقد ",
      });

      expect(result).toEqual({ companyId: COMPANY_ID, archivedAt: NOW });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_archive_company", {
        p_company_id: COMPANY_ID,
        p_reason: "انتهى التعاقد",
        p_actor_id: ADMIN_ID,
      });
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("passes a known database refusal on as its code", async () => {
      installRpc({
        platform_archive_company: { data: null, error: { message: "PLATFORM_ACTOR_REQUIRED" } },
      });

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "سبب" }),
      ).rejects.toThrow(new Error("PLATFORM_ACTOR_REQUIRED"));
    });

    it("hides the text of an unexpected database failure behind one code", async () => {
      installRpc({
        platform_archive_company: { data: null, error: { message: "relation x: secret detail" } },
      });

      await expect(
        platformArchiveCompany({ companyId: COMPANY_ID, reason: "سبب" }),
      ).rejects.toThrow(new Error(COMPANY_LIFECYCLE_FAILED));
    });
  });

  describe("platformRestoreCompany", () => {
    it("restores through the audited database function and returns the new status", async () => {
      installRpc({
        platform_restore_company: {
          data: { company_id: COMPANY_ID, status: "active", archived_at: null },
          error: null,
        },
      });

      await expect(platformRestoreCompany({ companyId: COMPANY_ID })).resolves.toEqual({
        companyId: COMPANY_ID,
        status: "active",
      });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_restore_company", {
        p_company_id: COMPANY_ID,
        p_actor_id: ADMIN_ID,
      });
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("passes a refusal during a deletion in progress on as its code", async () => {
      installRpc({
        platform_restore_company: {
          data: null,
          error: { message: "COMPANY_DELETION_IN_PROGRESS" },
        },
      });

      await expect(platformRestoreCompany({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error("COMPANY_DELETION_IN_PROGRESS"),
      );
    });
  });

  describe("platformCancelCompanyDeletion", () => {
    it("cancels through the audited database function", async () => {
      installRpc({ platform_cancel_company_deletion: BEGUN });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).resolves.toEqual({
        companyId: COMPANY_ID,
      });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_cancel_company_deletion", {
        p_company_id: COMPANY_ID,
        p_actor_id: ADMIN_ID,
      });
    });

    it("passes the refusal of a cancel during an open attempt on as its code", async () => {
      installRpc({
        platform_cancel_company_deletion: {
          data: null,
          error: { message: "COMPANY_DELETION_BUSY" },
        },
      });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error("COMPANY_DELETION_BUSY"),
      );
    });

    it("hides the text of an unexpected failure behind one code", async () => {
      installRpc({
        platform_cancel_company_deletion: { data: null, error: { message: "secret detail" } },
      });

      await expect(platformCancelCompanyDeletion({ companyId: COMPANY_ID })).rejects.toThrow(
        new Error(COMPANY_LIFECYCLE_FAILED),
      );
    });
  });

  describe("platformGetCompanyDeletion", () => {
    it.each([
      ["a suspended company with no records", SUSPENDED_COMPANY, SQL_NO_BLOCKERS, true],
      [
        "a suspended company with a concession invoice",
        SUSPENDED_COMPANY,
        { ...SQL_NO_BLOCKERS, concession_invoices: 1 },
        false,
      ],
      [
        "a suspended company with renter messages",
        SUSPENDED_COMPANY,
        { ...SQL_NO_BLOCKERS, renter_history: 2 },
        false,
      ],
      [
        "an empty active company",
        { ...SUSPENDED_COMPANY, status: "active" },
        SQL_NO_BLOCKERS,
        false,
      ],
    ] as const)("answers %s", async (_label, row, blockers, canDelete) => {
      installCompanyRow(row);
      installRpc({ company_delete_blockers: { data: blockers, error: null } });

      const state = await platformGetCompanyDeletion({ companyId: COMPANY_ID });
      expect(state.canDelete).toBe(canDelete);
      expect(state.blockers).toEqual({
        contracts: blockers.contracts,
        invoices: blockers.invoices,
        concessionInvoices: blockers.concession_invoices,
        payments: blockers.payments,
        paymentRequests: blockers.payment_requests,
        expenses: blockers.expenses,
        salaries: blockers.salaries,
        renterHistory: blockers.renter_history,
      });
      expect(state.deletionStartedAt).toBeNull();
    });

    it("reports a deletion in progress", async () => {
      installCompanyRow({ ...SUSPENDED_COMPANY, deletion_started_at: NOW });
      installRpc({ company_delete_blockers: { data: SQL_NO_BLOCKERS, error: null } });

      await expect(platformGetCompanyDeletion({ companyId: COMPANY_ID })).resolves.toMatchObject({
        canDelete: true,
        deletionStartedAt: NOW,
      });
    });
  });
});
