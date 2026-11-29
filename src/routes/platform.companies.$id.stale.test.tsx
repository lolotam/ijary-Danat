/**
 * @vitest-environment jsdom
 *
 * يثبّت أن صفحة الشركة توقف كل إجراء على صف قد يكون قديماً حتى تنجح إعادة
 * قراءته، وأنها لا ترسل حفظاً بلا تعديل، ولا تقول "حُفظ" وفي النموذج تعديل لم يُحفظ.
 *
 * Same harness as `platform.companies.$id.test.tsx` (kept apart for the size
 * ceiling): only the browser transports and the router are replaced.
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

/** أزرار الإجراءات التي تعتمد على حالة صف الشركة المعروض. */
const ACTIONS = [
  "common.save",
  "platformCompaniesUi.status.activate",
  "platformCompaniesUi.archive.button",
  "platformCompaniesUi.delete.button",
];

/** هل كل زر إجراء معطّل؟ */
function actionsDisabled(): boolean[] {
  return ACTIONS.map((text) => button(text).disabled);
}

/** يفشل حذف الشركة فتعيد الصفحة قراءتها، ثم يغلق نافذة الحذف. */
async function failDeleteSoTheCompanyReloads(): Promise<void> {
  state.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
  await act(async () => button("platformCompaniesUi.delete.button").click());
  await settle();
  typeInto("#platform-company-delete-name", "Acme");
  await act(async () => button("platformCompaniesUi.delete.confirm").click());
  await settle();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
}

/** يرسل نموذج التعديل مباشرة، كما يفعل Enter في حقل، دون المرور بالزر. */
async function submitForm(): Promise<void> {
  const form = document.querySelector("#platform-company-name-en")?.closest("form");
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe("the platform company page with a possibly stale row", () => {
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

  it("keeps the actions disabled when the route leaves A after a failed refresh and returns before A's reload lands", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const pendingB = deferred<ReturnType<typeof suspendedCompany>>();
    const pendingA = deferred<ReturnType<typeof suspendedCompany>>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockRejectedValueOnce(new Error("REFRESH_FAILED"))
      .mockReturnValueOnce(pendingB.promise)
      .mockReturnValueOnce(pendingA.promise);
    showRoute(COMPANY_A);
    await settle();
    await failDeleteSoTheCompanyReloads();

    showRoute(COMPANY_B);
    await settle();
    showRoute(COMPANY_A);
    await settle();

    expect(document.querySelector("h1")?.textContent).toBe(companyA.nameAr);
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));

    await act(async () => pendingA.resolve(companyA));
    await settle();
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => false));
  });

  it("keeps the row stale from a save conflict until its slow reload succeeds", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const stored = {
      ...companyA,
      nameEn: "Acme Elsewhere",
      updatedAt: "2026-01-03T00:00:00+00:00",
    };
    const slowReload = deferred<typeof stored>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockReturnValueOnce(slowReload.promise);
    state.updatePlatformCompany.mockRejectedValue(new Error("COMPANY_UPDATE_CONFLICT"));
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    await settle();
    await submitForm();

    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));
    expect(state.updatePlatformCompany).toHaveBeenCalledTimes(1);

    await act(async () => slowReload.resolve(stored));
    await settle();
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => false));
  });

  it("locks the version whose save conflicted after the route left it, until A's reload lands", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const pendingSave = deferred<typeof companyA>();
    const pendingB = deferred<typeof companyA>();
    const pendingA = deferred<typeof companyA>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockReturnValueOnce(pendingB.promise)
      .mockReturnValueOnce(pendingA.promise);
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    showRoute(COMPANY_B);
    await act(async () => pendingSave.reject(new Error("COMPANY_UPDATE_CONFLICT")));
    await settle();
    showRoute(COMPANY_A);
    await settle();

    expect(document.querySelector("h1")?.textContent).toBe(companyA.nameAr);
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));

    await act(async () =>
      pendingA.resolve({ ...companyA, updatedAt: "2026-01-03T00:00:00+00:00" }),
    );
    await settle();
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => false));
  });

  it("keeps the mark of a newer row on screen when an older save's conflict lands late", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const newer = { ...companyA, updatedAt: "2026-01-03T00:00:00+00:00" };
    const pendingSave = deferred<typeof companyA>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockResolvedValueOnce(newer)
      .mockRejectedValueOnce(new Error("REFRESH_FAILED"))
      .mockReturnValueOnce(new Promise<never>(() => undefined));
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    await failDeleteSoTheCompanyReloads();
    await failDeleteSoTheCompanyReloads();
    await act(async () => pendingSave.reject(new Error("COMPANY_UPDATE_CONFLICT")));
    await settle();

    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));
    expect(document.body.textContent).toContain("REFRESH_FAILED");
  });

  it("keeps a failed refresh's error when a save on the same version conflicts later", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const pendingSave = deferred<typeof companyA>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockRejectedValueOnce(new Error("REFRESH_FAILED"))
      .mockReturnValueOnce(new Promise<never>(() => undefined))
      .mockResolvedValueOnce(companyA);
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    await failDeleteSoTheCompanyReloads();
    await act(async () => pendingSave.reject(new Error("COMPANY_UPDATE_CONFLICT")));
    await settle();

    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));
    expect(document.body.textContent).toContain("REFRESH_FAILED");

    // The conflict's reload never settles; Retry still works and replaces it.
    await act(async () => button("platformCompaniesUi.detail.refreshRetry").click());
    await settle();
    expect(document.body.textContent).not.toContain("REFRESH_FAILED");
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => false));
  });

  it("offers Retry when a first save conflict's reload never settles", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    const pendingSave = deferred<typeof companyA>();
    state.fetchPlatformCompany
      .mockResolvedValueOnce(companyA)
      .mockReturnValueOnce(new Promise<never>(() => undefined))
      .mockResolvedValueOnce(companyA);
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Old");
    await act(async () => button("common.save").click());
    await act(async () => pendingSave.reject(new Error("COMPANY_UPDATE_CONFLICT")));
    await settle();
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => true));

    await act(async () => button("platformCompaniesUi.detail.refreshRetry").click());
    await settle();
    expect(actionsDisabled()).toEqual(ACTIONS.map(() => false));
  });

  it("sends no request for a save with nothing edited", async () => {
    state.fetchPlatformCompany.mockResolvedValue(suspendedCompany(COMPANY_A, "Acme"));
    showRoute(COMPANY_A);
    await settle();

    await act(async () => button("common.save").click());
    await settle();

    expect(state.updatePlatformCompany).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("platformCompaniesUi.detail.nothingToSave");
    expect(document.body.textContent).not.toContain("common.saved");
  });

  it("does not say saved when a field was edited while the save was pending", async () => {
    const companyA = suspendedCompany(COMPANY_A, "Acme");
    state.fetchPlatformCompany.mockResolvedValue(companyA);
    const pendingSave = deferred<typeof companyA>();
    state.updatePlatformCompany.mockReturnValue(pendingSave.promise);
    showRoute(COMPANY_A);
    await settle();

    typeInto("#platform-company-name-en", "Acme Holding");
    await act(async () => button("common.save").click());
    typeInto("#platform-company-phone", "+96551111111");
    await act(async () => pendingSave.resolve({ ...companyA, nameEn: "Acme Holding" }));
    await settle();

    expect(document.body.textContent).not.toContain("common.saved");
    const phone = document.querySelector("#platform-company-phone") as HTMLInputElement;
    expect(phone.value).toBe("+96551111111");
  });
});
