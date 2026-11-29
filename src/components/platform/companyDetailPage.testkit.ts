/**
 * أدوات اختبار صفحة الشركة في لوحة المنصة: صف شركة كما يعيده الخادم، ووعد مؤجل، وأدوات DOM.
 *
 * Kept apart from `platform.companies.$id.test.tsx` so that file stays under
 * the size ceiling; the module mocks stay in the test file, where Vitest
 * hoists them.
 */
import { act } from "react";

/** يبني شركة موقوفة فارغة كما يعيدها الخادم. */
export function suspendedCompany(id: string, nameEn: string) {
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
    updatedAt: "2026-01-02T00:00:00.123456+00:00",
    suspendedAt: "2026-01-02T00:00:00.000Z",
    suspendedReason: "closing",
    suspendedBy: null,
    archivedAt: null,
    archivedBy: null,
    deletionStartedAt: null,
  };
}

/** وعد يحله الاختبار متى شاء. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** ينتظر استقرار التأثيرات والوعود بعد تفاعل. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** آخر زر يحمل النص المطلوب. */
export function button(text: string): HTMLButtonElement {
  const matches = [...document.querySelectorAll("button")].filter(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!matches.length) throw new Error(`No button "${text}"`);
  return matches[matches.length - 1] as HTMLButtonElement;
}

/** يضع قيمة في حقل تحكمه React ويطلق حدث الإدخال. */
export function typeInto(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
