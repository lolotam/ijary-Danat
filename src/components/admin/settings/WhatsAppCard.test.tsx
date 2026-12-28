/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WhatsappSettingsStatus } from "@/fns/whatsappSettings";
import { dictionaries, LOCALE_STORAGE_KEY } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";
import type { EmbeddedSignupPublicConfig } from "@/whatsapp/embeddedSignup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  activate: vi.fn(),
  disconnect: vi.fn(),
  startQr: vi.fn(),
  completeSignup: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: "access" } } }) },
  },
}));
vi.mock("@/hooks/useIntegrationVisibility", () => ({
  useIntegrationVisibility: () => ({ isVisible: () => true }),
}));
vi.mock("@/fns/whatsappSettings", () => ({
  whatsappActivate: mocks.activate,
  whatsappDisconnect: mocks.disconnect,
  whatsappStartQr: mocks.startQr,
  whatsappStatus: mocks.status,
  whatsappCompleteEmbeddedSignup: mocks.completeSignup,
  whatsappEmbeddedSignupConfig: vi.fn().mockResolvedValue({
    appId: "test-app",
    configId: "test-config",
    graphApiVersion: "v1.0",
    extras: { sessionInfoVersion: "3" },
  } satisfies EmbeddedSignupPublicConfig),
}));

const { WhatsAppCard } = await import("@/components/admin/settings/WhatsAppCard");
const forbidden = "SUPPORT_SESSION_FORBIDDEN";
const qrError = "QR connection unavailable.";
const forbiddenMessageKey = "supportSession.error.SUPPORT_SESSION_FORBIDDEN";
const activeCloud = {
  id: "cloud-connection",
  method: "cloud_api",
  isActive: true,
  status: "connected",
  connectedNumber: null,
  lastSeenAt: null,
  connectedAt: null,
  lastError: null,
  lastQr: null,
} as const;
const connectedStatus = {
  active: activeCloud,
  connections: [
    activeCloud,
    { ...activeCloud, id: "qr-connection", method: "evolution_qr", isActive: false },
  ],
} satisfies WhatsappSettingsStatus;
const actions = {
  qr: { button: "whatsappSettings.startQr", reject: mocks.startQr },
  facebook: { button: "whatsappSettings.connectWithFacebook", reject: mocks.completeSignup },
  disconnect: { button: "whatsappSettings.disconnect", reject: mocks.disconnect },
  activate: { button: "whatsappSettings.method.evolution_qr", reject: mocks.activate },
};

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("FB", {
    init: vi.fn(),
    /** يحاكي عودة رمز OAuth وبيانات التسجيل من نافذة Meta دون تحميل SDK. */
    login: (respond: (result: { authResponse: { code: string } }) => void) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://www.facebook.com",
          data: {
            type: "WA_EMBEDDED_SIGNUP",
            event: "FINISH",
            data: { phone_number_id: "phone-id", waba_id: "business-id" },
          },
        }),
      );
      respond({ authResponse: { code: "sample-oauth-code" } });
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  vi.unstubAllGlobals();
});

/** ينتظر ظهور زر العملية وتمكينه بعد قراءة إعدادات الشركة. */
async function clickAction(label: string): Promise<void> {
  const button = await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const found = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label && !candidate.disabled,
    );
    if (!found) throw new Error(`No enabled button labeled ${label}`);
    return found;
  });
  await act(async () => button.click());
}

describe("WhatsApp company settings error notifications (T208)", () => {
  it.each([
    ["qr", "ar", forbidden, /جلسة الدعم/],
    ["qr", "en", forbidden, /support session/i],
    ["facebook", "ar", forbidden, /جلسة الدعم/],
    ["facebook", "en", forbidden, /support session/i],
    ["disconnect", "ar", forbidden, dictionaries.ar[forbiddenMessageKey]],
    ["disconnect", "en", forbidden, dictionaries.en[forbiddenMessageKey]],
    ["activate", "ar", forbidden, dictionaries.ar[forbiddenMessageKey]],
    ["activate", "en", forbidden, dictionaries.en[forbiddenMessageKey]],
    ["qr", "en", qrError, qrError],
    [
      "facebook",
      "en",
      "NUMBER_IN_USE",
      dictionaries.en["whatsappSettings.embeddedSignupNumberInUseToast"],
    ],
  ] as const)("shows the %s refusal in %s for %s", async (action, locale, error, expected) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    mocks.status.mockResolvedValue(
      action === "disconnect" || action === "activate"
        ? connectedStatus
        : { active: null, connections: [] },
    );
    actions[action].reject.mockRejectedValueOnce(new Error(error));
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <WhatsAppCard enabled dateFormatter={new Intl.DateTimeFormat(locale)} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await clickAction(dictionaries[locale][actions[action].button]);

    expect(mocks.toastError).toHaveBeenCalledWith(
      typeof expected === "string" ? expected : expect.stringMatching(expected),
    );
    expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain(forbidden);
  });
});
