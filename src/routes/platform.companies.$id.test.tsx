/**
 * @vitest-environment jsdom
 *
 * يثبّت أن صفحة الشركة لا تعرض شركة غير شركة الرابط الحالي، حتى حين يصل رد
 * عملية بدأت لشركة سابقة بعد تغيّر الرابط، وأن تحديث الشركة نفسها لا يمسح
 * تعديلاً لم يُحفظ.
 *
 * The router stays mounted while the route id changes, so a save, status
 * change or lifecycle callback started for one company can finish after the
 * page moved to another. Only the browser transports and the router are replaced; the page
 * and every panel on it are the real components.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button,
  deferred,
  settle,
  suspendedCompany,
  typeInto,
} from "@/components/platform/companyDetailPage.testkit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_A = "aaaaaaaa-1111-4111-8111-111111111111";
const COMPANY_B = "bbbbbbbb-2222-4222-8222-222222222222";

const state = vi.hoisted(() => ({
  params: { id: "" },
  fetchPlatformCompany: vi.fn(),
  fetchPlatformCompanyDeletion: vi.fn(),
  deletePlatformCompany: vi.fn(),
  updatePlatformCompany: vi.fn(),
  setPlatformCompanyStatus: vi.fn(),
  navigate: vi.fn(),
  locale: "ar",
}));

/**
 * وحدة نقل وهمية: الدوال المسمّاة كما يحددها الاختبار، وأي دالة أخرى طلب لا يُرد عليه.
 *
 * The panels the test is not about keep loading forever, so they render
 * without a fake for every call they make.
 */
function transport(named: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(named, {
    has: (target, key) => key in target || isTransportName(key),
    get: (target, key) =>
      key in target
        ? target[key as string]
        : isTransportName(key)
          ? () => new Promise<never>(() => undefined)
          : undefined,
  });
}

/**
 * هل المفتاح اسم دالة نقل يمكن أن يستوردها لوح؟
 *
 * `then` and symbols must stay absent: a module object answering `then` is
 * awaited as a promise and never settles.
 */
function isTransportName(key: string | symbol): boolean {
  return typeof key === "string" && key !== "then" && !key.startsWith("__");
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useParams: () => state.params,
  }),
  Link: ({ children }: { children: unknown }) => children,
  useNavigate: () => state.navigate,
}));

vi.mock("@/i18n/provider", () => {
  // One value per locale, as the provider gives a new `t` when the locale changes.
  const values = new Map<string, Record<string, unknown>>();
  const valueFor = (locale: string) => {
    if (!values.has(locale)) {
      values.set(locale, {
        t: (key: string) => key,
        dir: "rtl",
        locale,
        toggle: vi.fn(),
        setLocale: vi.fn(),
      });
    }
    return values.get(locale);
  };
  return {
    useI18n: () => valueFor(state.locale),
    useOptionalI18n: () => valueFor(state.locale),
  };
});

vi.mock("@/platform/platformFns", () =>
  transport({
    fetchPlatformCompany: state.fetchPlatformCompany,
    updatePlatformCompany: state.updatePlatformCompany,
    setPlatformCompanyStatus: state.setPlatformCompanyStatus,
    platformErrorMessage: (_t: unknown, cause: unknown) =>
      cause instanceof Error ? cause.message : "error",
  }),
);
vi.mock("@/platform/companyLifecycleFns", () =>
  transport({
    fetchPlatformCompanyDeletion: state.fetchPlatformCompanyDeletion,
    deletePlatformCompany: state.deletePlatformCompany,
  }),
);
vi.mock("@/platform/limitsFns", () => transport({}));
vi.mock("@/platform/domainsFns", () => transport({}));
vi.mock("@/platform/supportSessionFns", () => transport({}));

const { PlatformCompanyDetailPage } = await import("./platform.companies.$id");

let container: HTMLDivElement;
let root: Root;

/** يعرض الصفحة على رابط الشركة المعطاة. */
function showRoute(companyId: string): void {
  state.params = { id: companyId };
  act(() => root.render(<PlatformCompanyDetailPage />));
}

describe("the platform company page", () => {
  beforeEach(() => {
    state.fetchPlatformCompany.mockReset();
    state.fetchPlatformCompanyDeletion.mockReset().mockResolvedValue({
      canDelete: true,
      blockers: {
        contracts: 0,
        invoices: 0,
        concessionInvoices: 0,
        payments: 0,
        paymentRequests: 0,
        expenses: 0,
        salaries: 0,
        renterHistory: 0,
      },
      deletionStartedAt: null,
    });
    state.deletePlatformCompany.mockReset();
    state.updatePlatformCompany.mockReset();
    state.setPlatformCompanyStatus.mockReset();
    state.navigate.mockReset();
    state.locale = "ar";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
  });

  it("shows the route's company when a delete started for the previous one fails after the route changed", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const companyB = suspendedCompany(COMPANY_B, "Beta");
    state.fetchPlatformCompany.mockImplementation(async ({ companyId }: { companyId: string }) =>
      companyId === COMPANY_A ? companyA : companyB,
    );
    const pendingDelete = deferred<never>();
    state.deletePlatformCompany.mockReturnValue(pendingDelete.promise);

    showRoute(COMPANY_A);
    await settle();
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());

    showRoute(COMPANY_B);
    await settle();
    await act(async () => pendingDelete.reject(new Error("COMPANY_STORAGE_CLEANUP_FAILED")));
    await settle();

    expect(state.fetchPlatformCompany).toHaveBeenLastCalledWith({ companyId: COMPANY_B });
    expect(document.querySelector("h1")?.textContent).toBe(companyB.nameAr);
  });

  /** يعرض الشركة A، ثم يجعل كل قراءة تعيد A أو B بحسب المعرّف. */
  async function showCompanyA() {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const companyB = suspendedCompany(COMPANY_B, "Beta");
    state.fetchPlatformCompany.mockImplementation(async ({ companyId }: { companyId: string }) =>
      companyId === COMPANY_A ? companyA : companyB,
    );
    showRoute(COMPANY_A);
    await settle();
    return { companyA, companyB };
  }

  it("drops a save started for the previous company that succeeds after the route changed", async () => {
    const { companyA, companyB } = await showCompanyA();
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    showRoute(COMPANY_B);
    await settle();
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();

    expect(document.querySelector("h1")?.textContent).toBe(companyB.nameAr);
    const nameEn = document.querySelector("#platform-company-name-en") as HTMLInputElement;
    expect(nameEn.value).toBe(companyB.nameEn);
    expect(document.body.textContent).not.toContain("common.saved");
    expect(button("common.save").disabled).toBe(false);
  });

  it("drops a status change started for the previous company that succeeds after the route changed", async () => {
    const { companyB } = await showCompanyA();
    const pendingStatus = deferred<{ companyId: string; status: "active" }>();
    state.setPlatformCompanyStatus.mockReturnValue(pendingStatus.promise);

    await act(async () => button("platformCompaniesUi.status.activate").click());
    await settle();
    typeInto("#platform-company-status-reason", "paid again");
    await act(async () => button("platformCompaniesUi.status.confirm").click());
    showRoute(COMPANY_B);
    await settle();
    const readsBefore = state.fetchPlatformCompany.mock.calls.length;
    await act(async () => pendingStatus.resolve({ companyId: COMPANY_A, status: "active" }));
    await settle();

    expect(document.querySelector("h1")?.textContent).toBe(companyB.nameAr);
    expect(document.body.textContent).toContain("platformCompaniesUi.status.suspended");
    expect(document.body.textContent).not.toContain("platformCompaniesUi.status.active");
    expect(state.fetchPlatformCompany.mock.calls.length).toBe(readsBefore);
  });

  it("stays on the route's company when a delete started for the previous one succeeds after the route changed", async () => {
    await showCompanyA();
    const pendingDelete = deferred<{ companyId: string }>();
    state.deletePlatformCompany.mockReturnValue(pendingDelete.promise);

    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    showRoute(COMPANY_B);
    await settle();
    await act(async () => pendingDelete.resolve({ companyId: COMPANY_A }));
    await settle();

    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("keeps unsaved edits when a failed delete refreshes the same company", async () => {
    const { companyA } = await showCompanyA();
    state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();

    expect(state.fetchPlatformCompany).toHaveBeenCalledTimes(2);
    expect(document.querySelector("h1")?.textContent).toBe(companyA.nameAr);
    const nameEn = document.querySelector("#platform-company-name-en") as HTMLInputElement;
    expect(nameEn.value).toBe("Acme Holding");
  });

  it("saves only the edited field and keeps another admin's change shown after a refresh", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    // The other admin's write moved the row version past the one first loaded.
    const changedElsewhere = {
      ...companyA,
      phone: "+96550000000",
      updatedAt: "2026-01-03T00:00:00.654321+00:00",
    };
    state.fetchPlatformCompany.mockResolvedValueOnce(companyA).mockResolvedValue(changedElsewhere);
    state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
    state.updatePlatformCompany.mockResolvedValue({ ...changedElsewhere, nameEn: "Acme Holding" });
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Holding");
    // A failed delete reloads the company, now carrying the other admin's phone.
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();
    await act(async () => button("common.save").click());
    await settle();

    expect(state.updatePlatformCompany).toHaveBeenCalledWith({
      companyId: COMPANY_A,
      nameEn: "Acme Holding",
      expectedUpdatedAt: changedElsewhere.updatedAt,
    });
    const phone = document.querySelector("#platform-company-phone") as HTMLInputElement;
    expect(phone.value).toBe("+96550000000");
  });

  it("keeps a refresh that landed while a save was pending over the save's older row", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const refreshed = { ...companyA, phone: "+96550000000", status: "active" as const };
    state.fetchPlatformCompany.mockResolvedValueOnce(companyA).mockResolvedValue(refreshed);
    state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    // While the save's audit write is pending, a failed delete reloads the company.
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();

    const phone = document.querySelector("#platform-company-phone") as HTMLInputElement;
    expect(phone.value).toBe("+96550000000");
    expect(document.body.textContent).toContain("platformCompaniesUi.status.active");
    expect(state.fetchPlatformCompany).toHaveBeenCalledTimes(3);
  });

  it("keeps the saved name when a reload started before the save returns the old one", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const savedA = { ...companyA, nameEn: "Acme Holding" };
    const staleReload = deferred<typeof companyA>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockReturnValueOnce(staleReload.promise)
      .mockResolvedValue(savedA);
    state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
    state.updatePlatformCompany.mockResolvedValue(savedA);
    showRoute(COMPANY_A);
    await settle();

    // A failed delete starts a reload that stays pending.
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();
    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    await settle();
    await act(async () => staleReload.resolve(companyA));
    await settle();

    const nameEn = document.querySelector("#platform-company-name-en") as HTMLInputElement;
    expect(nameEn.value).toBe("Acme Holding");
  });

  it("drops a save for A that returns after the route went to B and back to A", async () => {
    const { companyA } = await showCompanyA();
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    showRoute(COMPANY_B);
    await settle();
    typeInto("#platform-company-phone", "+96551111111");
    showRoute(COMPANY_A);
    await settle();
    const readsBefore = state.fetchPlatformCompany.mock.calls.length;
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();

    const nameEn = document.querySelector("#platform-company-name-en") as HTMLInputElement;
    const phone = document.querySelector("#platform-company-phone") as HTMLInputElement;
    expect(nameEn.value).toBe(companyA.nameEn);
    expect(phone.value).toBe("");
    expect(state.fetchPlatformCompany.mock.calls.length).toBe(readsBefore + 1);
    expect(document.body.textContent).not.toContain("common.saved");
  });

  it.each([
    { outcome: "succeeds", finish: (save: ReturnType<typeof deferred>) => save.resolve(null) },
    {
      outcome: "fails",
      finish: (save: ReturnType<typeof deferred>) => save.reject(new Error("STALE_SAVE_FAILED")),
    },
  ])(
    "keeps a new save busy when an older save for A $outcome after A, B and A again",
    async ({ finish }) => {
      const { companyA } = await showCompanyA();
      const olderSave = deferred<unknown>();
      const newerSave = deferred<unknown>();
      state.updatePlatformCompany
        .mockReturnValueOnce(olderSave.promise)
        .mockReturnValueOnce(newerSave.promise);

      typeInto("#platform-company-name-en", "Acme Holding");
      await act(async () => button("common.save").click());
      showRoute(COMPANY_B);
      await settle();
      showRoute(COMPANY_A);
      await settle();
      typeInto("#platform-company-name-en", "Acme Group");
      await act(async () => button("common.save").click());
      await act(async () => finish(olderSave));
      await settle();

      expect(button("common.save").disabled).toBe(true);
      expect(document.body.textContent).not.toContain("STALE_SAVE_FAILED");
      expect(document.body.textContent).not.toContain("common.saved");

      await act(async () => newerSave.resolve({ ...companyA, nameEn: "Acme Group" }));
      await settle();
      expect(button("common.save").disabled).toBe(false);
      expect(document.body.textContent).toContain("common.saved");
    },
  );

  it("keeps the form and its edits when the refresh after a save fails, and retries it", async () => {
    const { companyA } = await showCompanyA();
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    showRoute(COMPANY_B);
    await settle();
    showRoute(COMPANY_A);
    await settle();
    typeInto("#platform-company-phone", "+96551111111");
    // The save lands on a rebuilt draft, so the page reads A again; that read fails.
    state.fetchPlatformCompany.mockRejectedValueOnce(new Error("REFRESH_FAILED"));
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();

    const refreshError = document.querySelector("[data-testid=company-refresh-error]");
    expect(refreshError?.textContent).toContain("REFRESH_FAILED");
    const phone = () => document.querySelector("#platform-company-phone") as HTMLInputElement;
    expect(phone().value).toBe("+96551111111");

    const readsBefore = state.fetchPlatformCompany.mock.calls.length;
    await act(async () => button("platformCompaniesUi.detail.refreshRetry").click());
    await settle();

    expect(state.fetchPlatformCompany.mock.calls.length).toBe(readsBefore + 1);
    expect(document.querySelector("[data-testid=company-refresh-error]")).toBeNull();
    expect(phone().value).toBe("+96551111111");
  });

  it("keeps every lifecycle action disabled after a failed refresh until a reload succeeds", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockRejectedValueOnce(new Error("REFRESH_FAILED"))
      .mockResolvedValue(companyA);
    state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
    showRoute(COMPANY_A);
    await settle();

    // A failed delete reloads the company; that read fails.
    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();

    const lifecycle = [
      "common.save",
      "platformCompaniesUi.status.activate",
      "platformCompaniesUi.archive.button",
      "platformCompaniesUi.delete.button",
    ];
    expect(document.querySelector("[data-testid=company-refresh-error]")).not.toBeNull();
    expect(lifecycle.map((text) => button(text).disabled)).toEqual(lifecycle.map(() => true));

    await act(async () => button("platformCompaniesUi.detail.refreshRetry").click());
    await settle();

    expect(lifecycle.map((text) => button(text).disabled)).toEqual(lifecycle.map(() => false));
  });

  it("sends the loaded row version and reads the company again when the save conflicts", async () => {
    const { companyA } = await showCompanyA();
    state.updatePlatformCompany.mockRejectedValue(new Error("COMPANY_UPDATE_CONFLICT"));
    const readsBefore = state.fetchPlatformCompany.mock.calls.length;

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    await settle();

    expect(state.updatePlatformCompany).toHaveBeenCalledWith({
      companyId: COMPANY_A,
      nameEn: "Acme Old",
      expectedUpdatedAt: companyA.updatedAt,
    });
    expect(state.fetchPlatformCompany.mock.calls.length).toBe(readsBefore + 1);
    expect(document.body.textContent).toContain("COMPANY_UPDATE_CONFLICT");
  });

  it("keeps a pending save busy when the locale changes", async () => {
    const { companyA } = await showCompanyA();
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    state.locale = "en";
    showRoute(COMPANY_A);
    await settle();

    expect(button("common.save").disabled).toBe(true);
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();
    expect(button("common.save").disabled).toBe(false);
  });

  it("disables saving while the company's deletion is in progress", async () => {
    state.fetchPlatformCompany.mockResolvedValue({
      ...suspendedCompany(COMPANY_A, "Acme"),
      deletionStartedAt: "2026-02-01T00:00:00.000Z",
    });

    showRoute(COMPANY_A);
    await settle();

    expect(button("common.save").disabled).toBe(true);
    expect(document.body.textContent).toContain(
      "platformCompaniesUi.detail.saveLockedDuringDeletion",
    );
  });

  it("ignores a slow answer for the previous company that lands after the new one", async () => {
    const slowA = deferred<ReturnType<typeof suspendedCompany>>();
    const companyB = suspendedCompany(COMPANY_B, "Beta");
    state.fetchPlatformCompany.mockImplementation(({ companyId }: { companyId: string }) =>
      companyId === COMPANY_A ? slowA.promise : Promise.resolve(companyB),
    );

    showRoute(COMPANY_A);
    showRoute(COMPANY_B);
    await settle();
    await act(async () => slowA.resolve(suspendedCompany(COMPANY_A, "Acme")));
    await settle();

    expect(document.querySelector("h1")?.textContent).toBe(companyB.nameAr);
  });
});
