/**
 * @vitest-environment jsdom
 *
 * يختبر لوحة التحكم في إظهار وإخفاء التكاملات مع حوار التأكيد عند الإخفاء.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { integrationVisibility } from "@/i18n/locales/ar/integrationVisibility";
import { I18nProvider } from "@/i18n/provider";
import { INTEGRATION_KEYS } from "@/lib/integrationCatalog";
import type { PlatformIntegrationStatus } from "@/platform/integrations";

const mocks = vi.hoisted(() => ({
  fetchPlatformIntegrations: vi.fn(),
  setPlatformIntegrationVisibility: vi.fn(),
}));

vi.mock("@/platform/integrationsFns", () => ({
  fetchPlatformIntegrations: mocks.fetchPlatformIntegrations,
  setPlatformIntegrationVisibility: mocks.setPlatformIntegrationVisibility,
}));

vi.mock("@/i18n/locales/ar", async (original) => ({
  ar: {
    ...(await original<typeof import("@/i18n/locales/ar")>()).ar,
    ...integrationVisibility,
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { IntegrationVisibilityPanel } = await import("./IntegrationVisibilityPanel");

const INITIAL_ROWS: PlatformIntegrationStatus[] = INTEGRATION_KEYS.map((key) => ({
  key,
  visible: true,
  updated_by: null,
  updated_at: "2026-11-29T10:00:00.000Z",
  company_count: key === "gmail" ? 4 : 0,
}));

let container: HTMLDivElement;
let root: Root;

/** يركّب لوحة إظهار التكاملات داخل مزوّد الترجمة العربية. */
function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider>
        <IntegrationVisibilityPanel />
      </I18nProvider>,
    ),
  );
}

/** ينتظر استقرار التأثيرات والوعود بعد التفاعل. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("IntegrationVisibilityPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchPlatformIntegrations.mockResolvedValue(INITIAL_ROWS);
    mocks.setPlatformIntegrationVisibility.mockResolvedValue({
      key: "gmail",
      visible: false,
      updated_by: "admin-1",
      updated_at: "2026-11-29T12:00:00.000Z",
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("renders grouped integrations and usage counts in Arabic", async () => {
    mount();
    await settle();

    expect(container.textContent).toContain(
      integrationVisibility["integrationVisibility.groups.inbox"],
    );
    expect(container.textContent).toContain(
      integrationVisibility["integrationVisibility.items.gmail"],
    );
    expect(container.textContent).toContain(
      integrationVisibility["integrationVisibility.usedBy"].replace("{count}", "4"),
    );
  });

  it("opens confirm AlertDialog when hiding an integration and calls server fn after confirm", async () => {
    mount();
    await settle();

    const gmailSwitch = document.querySelector("#platform-integration-gmail") as HTMLButtonElement;
    expect(gmailSwitch).not.toBeNull();

    await act(async () => {
      gmailSwitch.click();
    });
    await settle();

    expect(mocks.setPlatformIntegrationVisibility).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      integrationVisibility["integrationVisibility.confirmHideBody"].replace("{count}", "4"),
    );

    const confirmButton = [...document.querySelectorAll("button")].find(
      (btn) =>
        btn.textContent?.trim() === integrationVisibility["integrationVisibility.confirmAction"],
    );
    expect(confirmButton).toBeDefined();

    await act(async () => {
      confirmButton!.click();
    });
    await settle();

    expect(mocks.setPlatformIntegrationVisibility).toHaveBeenCalledWith({
      key: "gmail",
      visible: false,
    });
  });
});
