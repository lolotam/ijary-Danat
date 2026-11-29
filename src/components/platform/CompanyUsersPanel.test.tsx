/**
 * @vitest-environment jsdom
 *
 * يثبّت سلوك لوحة حسابات الشركة: كل إجراء ينادي العملية التي تخصّه.
 *
 * The panel is the only place a super admin touches another company's
 * accounts, so an action that reached the wrong operation — or the wrong
 * account — is the failure this file guards against.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  // The translator is one function for the whole file: a new one on every
  // render would give the panel a new `t` each time, and its load effect
  // would then run forever.
  const t = (key: string) =>
    key.startsWith("platformCompanies.error.") ? `translated:${key}` : key;
  return {
    t,
    fetchPlatformCompanyUsers: vi.fn(),
    setPlatformCompanyUserActive: vi.fn(),
    createPlatformCompanyUser: vi.fn(),
    resetPlatformCompanyUserPassword: vi.fn(),
    setPlatformCompanyOwner: vi.fn(),
    deletePlatformCompanyUser: vi.fn(),
  };
});

vi.mock("@/platform/platformFns", async (original) => ({
  ...(await original<typeof import("@/platform/platformFns")>()),
  fetchPlatformCompanyUsers: mocks.fetchPlatformCompanyUsers,
  setPlatformCompanyUserActive: mocks.setPlatformCompanyUserActive,
  createPlatformCompanyUser: mocks.createPlatformCompanyUser,
  resetPlatformCompanyUserPassword: mocks.resetPlatformCompanyUserPassword,
  setPlatformCompanyOwner: mocks.setPlatformCompanyOwner,
  deletePlatformCompanyUser: mocks.deletePlatformCompanyUser,
}));

// The provider is replaced so the rendered text is the translation key itself:
// the catalogue this slice ships is registered by the manager, and a test that
// depended on that registration would break the moment it lands.
vi.mock("@/i18n/provider", () => ({
  useI18n: () => ({
    t: mocks.t,
    locale: "ar",
    dir: "rtl",
    setLocale: vi.fn(),
    toggle: vi.fn(),
  }),
  useOptionalI18n: () => ({
    t: mocks.t,
    locale: "ar",
    dir: "rtl",
    setLocale: vi.fn(),
    toggle: vi.fn(),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CompanyUsersPanel } = await import("./CompanyUsersPanel");

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

/** حساب موقوف كما تعرضه اللوحة. */
const USER = {
  id: USER_ID,
  displayName: "Sara",
  username: "sara",
  email: "sara@acme.test",
  phone: null,
  isActive: false,
  isCompanyOwner: false,
  mustChangePassword: false,
  roles: ["accountant" as const],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const OWNER_ID = "44444444-4444-4444-8444-444444444444";
const SECOND_ADMIN_ID = "55555555-5555-4555-8555-555555555555";

const OWNER = {
  id: OWNER_ID,
  displayName: "Owner",
  username: "owner",
  email: "owner@acme.test",
  phone: null,
  isActive: true,
  isCompanyOwner: true,
  mustChangePassword: false,
  roles: ["admin" as const],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const SECOND_ADMIN = {
  id: SECOND_ADMIN_ID,
  displayName: "Second Admin",
  username: "admin2",
  email: "admin2@acme.test",
  phone: null,
  isActive: true,
  isCompanyOwner: false,
  mustChangePassword: false,
  roles: ["admin" as const],
  createdAt: "2026-01-02T00:00:00.000Z",
};

let container: HTMLDivElement;
let root: Root;

/** يركّب لوحة حسابات الشركة. */
function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<CompanyUsersPanel companyId={COMPANY_ID} />));
}

/** ينتظر استقرار التأثيرات والوعود بعد تفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** أول زر يحمل النص المطلوب. */
function button(text: string): HTMLButtonElement {
  const match = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!match) throw new Error(`No button "${text}"`);
  return match as HTMLButtonElement;
}

describe("the company users panel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchPlatformCompanyUsers.mockResolvedValue({ rows: [USER], count: 1 });
    mocks.setPlatformCompanyUserActive.mockResolvedValue({ userId: USER_ID, isActive: true });
    mocks.resetPlatformCompanyUserPassword.mockResolvedValue({
      userId: USER_ID,
      tempPassword: "Tmp-S3cret-Pass",
    });
    mocks.setPlatformCompanyOwner.mockResolvedValue({
      userId: SECOND_ADMIN_ID,
      previousOwnerId: OWNER_ID,
    });
    mocks.deletePlatformCompanyUser.mockResolvedValue({ deleted: true, userId: USER_ID });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("reactivates the account the super admin chose", async () => {
    mount();
    await settle();

    await act(async () => button("platformCompaniesUi.users.activate").click());
    await settle();

    expect(mocks.setPlatformCompanyUserActive).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: USER_ID,
      isActive: true,
    });
  });

  it("resets the password of the account the super admin chose", async () => {
    mount();
    await settle();

    await act(async () => button("platformCompaniesUi.users.resetPassword").click());
    await settle();
    await act(async () => button("common.confirm").click());
    await settle();

    expect(mocks.resetPlatformCompanyUserPassword).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: USER_ID,
    });
    expect(document.body.textContent).toContain("Tmp-S3cret-Pass");
  });

  it("shows the primary owner badge, transfers ownership to an active admin, and deletes a user", async () => {
    mocks.fetchPlatformCompanyUsers.mockResolvedValue({
      rows: [OWNER, SECOND_ADMIN],
      count: 2,
    });
    mount();
    await settle();

    expect(document.body.textContent).toContain("platformCompaniesUi.users.primaryOwner");

    await act(async () => button("platformCompaniesUi.users.makeOwner").click());
    await settle();
    await act(async () => button("common.confirm").click());
    await settle();

    expect(mocks.setPlatformCompanyOwner).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: SECOND_ADMIN_ID,
    });

    await act(async () => button("platformCompaniesUi.users.delete").click());
    await settle();
    expect(document.body.textContent).toContain("platformCompaniesUi.users.delete.ownerBody");
    await act(async () => button("common.confirm").click());
    await settle();

    expect(mocks.deletePlatformCompanyUser).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: OWNER_ID,
    });
  });

  it("shows make-owner and delete errors inside the open dialog and clears them on close", async () => {
    mocks.fetchPlatformCompanyUsers.mockResolvedValue({
      rows: [OWNER, SECOND_ADMIN],
      count: 2,
    });
    mocks.setPlatformCompanyOwner.mockRejectedValueOnce(new Error("OWNER_MUST_BE_ACTIVE"));
    mocks.deletePlatformCompanyUser.mockRejectedValueOnce(new Error("PLATFORM_ADMIN_PROTECTED"));

    mount();
    await settle();

    // Make-owner error appears inside the alertdialog and clears when cancelled.
    await act(async () => button("platformCompaniesUi.users.makeOwner").click());
    await settle();
    await act(async () => button("common.confirm").click());
    await settle();

    const ownerDialog = document.querySelector('[role="alertdialog"]');
    expect(ownerDialog?.querySelector('[role="alert"]')?.textContent).toBe(
      "translated:platformCompanies.error.OWNER_MUST_BE_ACTIVE",
    );

    await act(async () => button("common.cancel").click());
    await settle();
    await act(async () => button("platformCompaniesUi.users.makeOwner").click());
    await settle();
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')).toBeNull();
    await act(async () => button("common.cancel").click());
    await settle();

    // Delete error appears inside the alertdialog and clears when cancelled.
    await act(async () => button("platformCompaniesUi.users.delete").click());
    await settle();
    await act(async () => button("common.confirm").click());
    await settle();

    const deleteDialog = document.querySelector('[role="alertdialog"]');
    expect(deleteDialog?.querySelector('[role="alert"]')?.textContent).toBe(
      "translated:platformCompanies.error.PLATFORM_ADMIN_PROTECTED",
    );

    await act(async () => button("common.cancel").click());
    await settle();
    await act(async () => button("platformCompaniesUi.users.delete").click());
    await settle();
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')).toBeNull();
  });

  it("loads the next page with load more and resets to page one on refresh", async () => {
    mocks.fetchPlatformCompanyUsers
      .mockResolvedValueOnce({ rows: [OWNER], count: 2 })
      .mockResolvedValueOnce({ rows: [SECOND_ADMIN], count: 2 })
      .mockResolvedValueOnce({ rows: [OWNER], count: 2 });

    mount();
    await settle();

    expect(mocks.fetchPlatformCompanyUsers).toHaveBeenNthCalledWith(1, {
      companyId: COMPANY_ID,
      limit: 50,
      offset: 0,
    });
    expect(document.body.textContent).toContain("platformCompaniesUi.users.loadMore");

    await act(async () => button("platformCompaniesUi.users.loadMore").click());
    await settle();

    expect(mocks.fetchPlatformCompanyUsers).toHaveBeenNthCalledWith(2, {
      companyId: COMPANY_ID,
      limit: 50,
      offset: 1,
    });
    expect(document.body.textContent).toContain("Second Admin");
    expect(document.body.textContent).not.toContain("platformCompaniesUi.users.loadMore");

    await act(async () => button("platformCompaniesUi.users.refresh").click());
    await settle();

    expect(mocks.fetchPlatformCompanyUsers).toHaveBeenNthCalledWith(3, {
      companyId: COMPANY_ID,
      limit: 50,
      offset: 0,
    });
  });

  it("discards a stale loadMore response if a refresh resolves first", async () => {
    let resolveLoadMore!: (value: { rows: (typeof OWNER)[]; count: number }) => void;
    const loadMorePromise = new Promise<{ rows: (typeof OWNER)[]; count: number }>((resolve) => {
      resolveLoadMore = resolve;
    });

    const FIRST_PAGE_ADMIN = {
      ...OWNER,
      displayName: "First Page Admin",
    };

    const STALE_PAGE_ADMIN = {
      ...SECOND_ADMIN,
      displayName: "Stale Page Admin",
    };

    const REFRESHED_ADMIN = {
      ...SECOND_ADMIN,
      displayName: "Refreshed Admin",
    };

    mocks.fetchPlatformCompanyUsers
      .mockResolvedValueOnce({ rows: [FIRST_PAGE_ADMIN], count: 2 })
      .mockReturnValueOnce(loadMorePromise)
      .mockResolvedValueOnce({ rows: [REFRESHED_ADMIN], count: 2 });

    mount();
    await settle();

    // Start loadMore, leaving its request pending.
    await act(async () => button("platformCompaniesUi.users.loadMore").click());

    // Trigger refresh while loadMore is still in flight; refresh resolves first.
    await act(async () => button("platformCompaniesUi.users.refresh").click());
    await settle();

    expect(document.body.textContent).toContain("Refreshed Admin");
    expect(document.body.textContent).not.toContain("First Page Admin");
    expect(document.body.textContent).not.toContain("Stale Page Admin");

    // Now the stale loadMore resolves; its rows must be discarded.
    await act(async () => {
      resolveLoadMore({ rows: [STALE_PAGE_ADMIN], count: 2 });
    });
    await settle();

    expect(document.body.textContent).toContain("Refreshed Admin");
    expect(document.body.textContent).not.toContain("Stale Page Admin");
    expect(document.body.textContent).not.toContain("First Page Admin");
  });
});
