/**
 * @vitest-environment jsdom
 *
 * اختبارات المكوّن `TableState` في `Phase2Ui` لخاصية `onRetry` الاختيارية.
 *
 * تتحقّق من عرض زر إعادة المحاولة فقط في حالة الخطأ عند تمرير `onRetry`،
 * وبقاء السلوك الحالي كما هو عند غيابه، وعدم ظهوره في حالات التحميل والفراغ والنجاح.
 */
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TableState } from "@/components/admin/Phase2Ui";
import { LOCALE_STORAGE_KEY, dictionaries } from "@/i18n/dictionary";
import { I18nProvider } from "@/i18n/provider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type TableStateWithRetryProps = ComponentProps<typeof TableState> & {
  onRetry?: () => void;
};

let container: HTMLDivElement;
let root: Root;

/** يركّب `TableState` باللغة والخصائص المطلوبة داخل `I18nProvider` حقيقي. */
async function renderTableState(
  props: TableStateWithRetryProps,
  locale: "ar" | "en" = "en",
): Promise<void> {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const Component = TableState as (p: TableStateWithRetryProps) => React.JSX.Element;
  await act(async () => {
    root.render(
      <I18nProvider>
        <Component {...props} />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  document.body.replaceChildren();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("TableState onRetry behavior", () => {
  it("renders a retry button labelled common.retry in the error state when onRetry is supplied", async () => {
    const onRetry = vi.fn();
    await renderTableState({ loading: false, error: true, empty: false, onRetry, children: "ok" });

    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    const retryLabel = dictionaries.en["common.retry"] ?? "Retry";
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === retryLabel,
    );
    expect(button).toBeDefined();

    await act(async () => {
      button!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders only common.error and no button when onRetry is omitted", async () => {
    await renderTableState({ loading: false, error: true, empty: false, children: "ok" });

    expect(container.textContent).toContain(dictionaries.en["common.error"]);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it.each([
    { state: "loading", loading: true, empty: false, expectedText: "" },
    { state: "empty", loading: false, empty: true, expectedText: dictionaries.en["common.empty"] },
    { state: "success", loading: false, empty: false, expectedText: "rows content" },
  ])(
    "never renders the retry button or calls onRetry in the $state state",
    async ({ loading, empty, expectedText }) => {
      const onRetry = vi.fn();
      await renderTableState({
        loading,
        error: false,
        empty,
        onRetry,
        children: <span>rows content</span>,
      });

      expect(container.querySelectorAll("button")).toHaveLength(0);
      expect(onRetry).not.toHaveBeenCalled();
      if (expectedText) expect(container.textContent).toContain(expectedText);
    },
  );
});
