/**
 * @vitest-environment jsdom
 *
 * يثبّت أن نافذة الأرشفة لا تُؤكَّد بلا سبب، وأن الاستعادة لا تطلبه.
 *
 * Only the browser transport is replaced; the translator returns the key.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => {
  const t = (key: string) => key;
  return { t, archivePlatformCompany: vi.fn(), restorePlatformCompany: vi.fn() };
});

vi.mock("@/platform/companyLifecycleFns", () => ({
  archivePlatformCompany: mocks.archivePlatformCompany,
  restorePlatformCompany: mocks.restorePlatformCompany,
}));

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

const { CompanyArchiveControl } = await import("./CompanyArchiveControl");

let container: HTMLDivElement;
let root: Root;
let onChanged: Mock<() => void>;

/** يركّب الزر بحالة الأرشفة المطلوبة. */
function mount(archived: boolean): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <CompanyArchiveControl companyId={COMPANY_ID} archived={archived} onChanged={onChanged} />,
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

/** يكتب سبباً في حقل السبب الذي تحكمه React. */
function typeReason(value: string): void {
  const area = document.querySelector("#platform-company-archive-reason") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the company archive control", () => {
  beforeEach(() => {
    onChanged = vi.fn<() => void>();
    mocks.archivePlatformCompany.mockReset().mockResolvedValue({
      companyId: COMPANY_ID,
      archivedAt: "2026-02-01T00:00:00.000Z",
    });
    mocks.restorePlatformCompany.mockReset().mockResolvedValue({
      companyId: COMPANY_ID,
      status: "active",
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("requires a reason before the archive can be confirmed", async () => {
    mount(false);
    await act(async () => button("platformCompaniesUi.archive.button").click());
    await settle();

    expect(button("platformCompaniesUi.archive.confirm").disabled).toBe(true);
    typeReason("   ");
    expect(button("platformCompaniesUi.archive.confirm").disabled).toBe(true);
    typeReason(" انتهى التعاقد ");
    expect(button("platformCompaniesUi.archive.confirm").disabled).toBe(false);

    await act(async () => button("platformCompaniesUi.archive.confirm").click());
    await settle();

    expect(mocks.archivePlatformCompany).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      reason: "انتهى التعاقد",
    });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("restores an archived company without asking for a reason", async () => {
    mount(true);
    await act(async () => button("platformCompaniesUi.restore.button").click());
    await settle();

    expect(document.querySelector("#platform-company-archive-reason")).toBeNull();
    await act(async () => button("platformCompaniesUi.restore.confirm").click());
    await settle();

    expect(mocks.restorePlatformCompany).toHaveBeenCalledWith({ companyId: COMPANY_ID });
    expect(onChanged).toHaveBeenCalledOnce();
  });
});
