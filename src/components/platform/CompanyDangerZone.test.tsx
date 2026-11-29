/**
 * @vitest-environment jsdom
 *
 * يثبّت أن الحذف النهائي لا يُتاح لشركة تحمل سجلات، ولا يُؤكَّد قبل كتابة اسمها، وأن الحذف الجاري يُعاد أو يُلغى.
 *
 * Only the browser transport is replaced; the zone's own enable/disable logic
 * stays real. The translator returns the key, so the assertions do not depend
 * on the catalogue wording.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => {
  const t = vi.fn((key: string) => key);
  return {
    t,
    fetchPlatformCompanyDeletion: vi.fn(),
    deletePlatformCompany: vi.fn(),
    cancelPlatformCompanyDeletion: vi.fn(),
  };
});

vi.mock("@/platform/companyLifecycleFns", () => ({
  fetchPlatformCompanyDeletion: mocks.fetchPlatformCompanyDeletion,
  deletePlatformCompany: mocks.deletePlatformCompany,
  cancelPlatformCompanyDeletion: mocks.cancelPlatformCompanyDeletion,
}));

/** عدّادات فارغة لكل نوع سجل يمنع الحذف. */
const NO_BLOCKERS = {
  contracts: 0,
  invoices: 0,
  concessionInvoices: 0,
  payments: 0,
  paymentRequests: 0,
  expenses: 0,
  salaries: 0,
  renterHistory: 0,
};

vi.mock("@/i18n/provider", () => ({
  useI18n: () => ({ t: mocks.t, locale: "ar", dir: "rtl", setLocale: vi.fn(), toggle: vi.fn() }),
  useOptionalI18n: () => ({
    t: mocks.t,
    locale: "ar",
    dir: "rtl",
    setLocale: vi.fn(),
    toggle: vi.fn(),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CompanyDangerZone } = await import("./CompanyDangerZone");

let container: HTMLDivElement;
let root: Root;
let onDeleted: Mock<() => void>;
let onChanged: Mock<() => void>;

/** يركّب منطقة الحذف لشركة اسمها «أكمي» / Acme. */
function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <CompanyDangerZone
        companyId={COMPANY_ID}
        nameAr="أكمي"
        nameEn="Acme"
        refreshKey="suspended"
        onDeleted={onDeleted}
        onChanged={onChanged}
      />,
    ),
  );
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

describe("the company danger zone", () => {
  beforeEach(() => {
    onDeleted = vi.fn<() => void>();
    onChanged = vi.fn<() => void>();
    mocks.t.mockReset().mockImplementation((key: string) => key);
    mocks.fetchPlatformCompanyDeletion.mockReset();
    mocks.deletePlatformCompany.mockReset().mockResolvedValue({ companyId: COMPANY_ID });
    mocks.cancelPlatformCompanyDeletion.mockReset().mockResolvedValue({ companyId: COMPANY_ID });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("disables the delete button and shows the counts when the company holds records", async () => {
    mocks.fetchPlatformCompanyDeletion.mockResolvedValue({
      canDelete: false,
      blockers: {
        contracts: 3,
        invoices: 0,
        concessionInvoices: 2,
        payments: 7,
        paymentRequests: 5,
        expenses: 4,
        salaries: 6,
        renterHistory: 1,
      },
      deletionStartedAt: null,
    });
    mount();
    await settle();

    expect(button("platformCompaniesUi.delete.button").disabled).toBe(true);
    const items = [...document.querySelectorAll("[data-testid=company-delete-blockers] li")].map(
      (item) => item.textContent?.replace(/\s+/g, ""),
    );
    expect(items).toEqual([
      "platformCompaniesUi.delete.contracts:3",
      "platformCompaniesUi.delete.invoices:0",
      "platformCompaniesUi.delete.concessionInvoices:2",
      "platformCompaniesUi.delete.payments:7",
      "platformCompaniesUi.delete.paymentRequests:5",
      "platformCompaniesUi.delete.expenses:4",
      "platformCompaniesUi.delete.salaries:6",
      "platformCompaniesUi.delete.renterHistory:1",
    ]);
  });

  it("keeps the confirm button disabled until the name is typed, then sends it as typed", async () => {
    mocks.fetchPlatformCompanyDeletion.mockResolvedValue({
      canDelete: true,
      blockers: NO_BLOCKERS,
      deletionStartedAt: null,
    });
    mount();
    await settle();

    const deleteButton = button("platformCompaniesUi.delete.button");
    expect(deleteButton.disabled).toBe(false);
    await act(async () => deleteButton.click());
    await settle();

    expect(button("platformCompaniesUi.delete.confirm").disabled).toBe(true);
    typeInto("#platform-company-delete-name", "Acm");
    expect(button("platformCompaniesUi.delete.confirm").disabled).toBe(true);
    typeInto("#platform-company-delete-name", "Acme\t");
    expect(button("platformCompaniesUi.delete.confirm").disabled).toBe(true);
    typeInto("#platform-company-delete-name", "  Acme ");
    expect(button("platformCompaniesUi.delete.confirm").disabled).toBe(false);

    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();

    expect(mocks.deletePlatformCompany).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      confirmName: "  Acme ",
    });
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it("after a failed delete, reads the state again and shows retry and cancel", async () => {
    mocks.fetchPlatformCompanyDeletion
      .mockResolvedValueOnce({ canDelete: true, blockers: NO_BLOCKERS, deletionStartedAt: null })
      .mockResolvedValue({
        canDelete: true,
        blockers: NO_BLOCKERS,
        deletionStartedAt: "2026-11-29T10:00:00Z",
      });
    mocks.deletePlatformCompany.mockRejectedValue(new Error("COMPANY_STORAGE_CLEANUP_FAILED"));
    mount();
    await settle();

    await act(async () => button("platformCompaniesUi.delete.button").click());
    await settle();
    typeInto("#platform-company-delete-name", "Acme");
    await act(async () => button("platformCompaniesUi.delete.confirm").click());
    await settle();

    expect(onDeleted).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(mocks.fetchPlatformCompanyDeletion).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-testid=company-delete-in-progress]")).not.toBeNull();
    expect(button("platformCompaniesUi.delete.retry").disabled).toBe(false);
    expect(button("platformCompaniesUi.delete.cancelDeletion").disabled).toBe(false);
  });

  it("cancels a deletion in progress and asks the page to reload the company", async () => {
    mocks.fetchPlatformCompanyDeletion
      .mockResolvedValueOnce({
        canDelete: true,
        blockers: NO_BLOCKERS,
        deletionStartedAt: "2026-11-29T10:00:00Z",
      })
      .mockResolvedValue({ canDelete: true, blockers: NO_BLOCKERS, deletionStartedAt: null });
    mount();
    await settle();

    await act(async () => button("platformCompaniesUi.delete.cancelDeletion").click());
    await settle();

    expect(mocks.cancelPlatformCompanyDeletion).toHaveBeenCalledWith({ companyId: COMPANY_ID });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-testid=company-delete-in-progress]")).toBeNull();
    expect(button("platformCompaniesUi.delete.button").disabled).toBe(false);
  });

  it("keeps the deletion in progress and says to wait for the open attempt when a cancel is refused as busy", async () => {
    const { platformCompanies: ar } = await import("@/i18n/locales/ar/platformCompanies");
    const { platformCompanies: en } = await import("@/i18n/locales/en/platformCompanies");
    const busyKey = "platformCompanies.error.COMPANY_DELETION_BUSY";
    expect(ar[busyKey]).toBeTruthy();
    expect(en[busyKey]).toMatch(/try again once the attempt ends, or after 24 hours/i);
    mocks.t.mockImplementation((key: string) => (key === busyKey ? en[busyKey] : key));
    mocks.fetchPlatformCompanyDeletion.mockResolvedValue({
      canDelete: true,
      blockers: NO_BLOCKERS,
      deletionStartedAt: "2026-11-29T10:00:00Z",
    });
    mocks.cancelPlatformCompanyDeletion.mockRejectedValue(new Error("COMPANY_DELETION_BUSY"));
    mount();
    await settle();

    await act(async () => button("platformCompaniesUi.delete.cancelDeletion").click());
    await settle();

    expect(document.querySelector("[role=alert]")?.textContent).toBe(en[busyKey]);
    expect(document.querySelector("[data-testid=company-delete-in-progress]")).not.toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
