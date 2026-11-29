/**
 * @vitest-environment jsdom
 *
 * يختبر إخفاء بطاقة Gmail في صفحة تكاملات الشركة عندما يكون التكامل مخفياً على المنصة.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/i18n/provider";
import type { IntegrationKey } from "@/lib/integrationCatalog";

const mocks = vi.hoisted(() => ({
  visibleKeys: new Set<IntegrationKey>(["gmail", "myfatoorah", "whatsapp_evolution"]),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
}));

vi.mock("@/hooks/useIntegrationVisibility", () => ({
  useIntegrationVisibility: () => ({
    isLoading: false,
    isError: false,
    visibleKeys: [...mocks.visibleKeys],
    isVisible: (key: IntegrationKey) => mocks.visibleKeys.has(key),
  }),
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    isLoading: false,
    can: () => true,
  }),
}));

vi.mock("@/hooks/useGmailConnection", () => ({
  useGmailConnection: () => ({ isLoading: false, data: null }),
  useConnectGmail: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDisconnectGmail: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useRunGmailSync: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

vi.mock("@/components/admin/settings/PaymentGatewayCard", () => ({
  PaymentGatewayCard: () => <div data-testid="payment-gateway-card" />,
}));

vi.mock("@/components/admin/settings/WhatsAppCard", () => ({
  WhatsAppCard: () => <div data-testid="whatsapp-card" />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { IntegrationsPage } = await import("./admin.settings.integrations");

let container: HTMLDivElement;
let root: Root;

function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <IntegrationsPage />
        </I18nProvider>
      </QueryClientProvider>,
    ),
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("IntegrationsPage visibility", () => {
  beforeEach(() => {
    mocks.visibleKeys = new Set<IntegrationKey>(["gmail", "myfatoorah", "whatsapp_evolution"]);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it("renders the Gmail card when gmail is visible", async () => {
    mount();
    await settle();

    expect(container.textContent).toContain("Gmail");
  });

  it("does NOT render the Gmail card when gmail is hidden", async () => {
    mocks.visibleKeys = new Set<IntegrationKey>(["myfatoorah", "whatsapp_evolution"]);
    mount();
    await settle();

    expect(container.textContent).not.toContain("Gmail");
  });
});
