/**
 * @vitest-environment jsdom
 *
 * يثبّت أن صفحة الشركة لا تعرض شركة غير شركة الرابط الحالي، حتى حين يصل رد
 * عملية بدأت لشركة سابقة بعد تغيّر الرابط.
 *
 * The router stays mounted while the route id changes, so a lifecycle
 * callback started for one company can finish after the page moved to
 * another. Only the browser transports and the router are replaced; the page
 * and every panel on it are the real components.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_A = "aaaaaaaa-1111-4111-8111-111111111111";
const COMPANY_B = "bbbbbbbb-2222-4222-8222-222222222222";

const state = vi.hoisted(() => ({
  params: { id: "" },
  fetchPlatformCompany: vi.fn(),
  fetchPlatformCompanyDeletion: vi.fn(),
  deletePlatformCompany: vi.fn(),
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
  useNavigate: () => vi.fn(),
}));

vi.mock("@/i18n/provider", () => {
  const value = {
    t: (key: string) => key,
    dir: "rtl",
    locale: "ar",
    toggle: vi.fn(),
    setLocale: vi.fn(),
  };
  return { useI18n: () => value, useOptionalI18n: () => value };
});

vi.mock("@/platform/platformFns", () =>
  transport({
    fetchPlatformCompany: state.fetchPlatformCompany,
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

/** يبني شركة موقوفة فارغة كما يعيدها الخادم. */
function suspendedCompany(id: string, nameEn: string) {
  return {
    id,
    slug: nameEn.toLowerCase(),
    nameAr: `${nameEn}-ar`,
    nameEn,
    status: "suspended" as const,
    email: null,
    phone: null,
    whatsapp: null,
    addressAr: null,
    addressEn: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    suspendedAt: "2026-01-02T00:00:00.000Z",
    suspendedReason: "closing",
    suspendedBy: null,
    archivedAt: null,
    archivedBy: null,
    deletionStartedAt: null,
  };
}

/** وعد يحله الاختبار متى شاء. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;

/** يعرض الصفحة على رابط الشركة المعطاة. */
function showRoute(companyId: string): void {
  state.params = { id: companyId };
  act(() => root.render(<PlatformCompanyDetailPage />));
}

/** ينتظر استقرار التأثيرات والوعود بعد تفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** آخر زر يحمل النص المطلوب. */
function button(text: string): HTMLButtonElement {
  const matches = [...document.querySelectorAll("button")].filter(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!matches.length) throw new Error(`No button "${text}"`);
  return matches[matches.length - 1] as HTMLButtonElement;
}

/** يضع قيمة في حقل تحكمه React ويطلق حدث الإدخال. */
function typeInto(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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
