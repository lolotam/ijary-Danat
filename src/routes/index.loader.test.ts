/**
 * @vitest-environment jsdom
 *
 * يتحقق من تحويلات محمّل الصفحة الجذرية `/` لكل نوع مضيف.
 *
 * The decision itself is covered in `rootPageDecision.test.ts`; this file
 * proves the loader turns each decision into the right redirect, which a type
 * check cannot: a missing branch silently renders the marketing page instead.
 */
import { isRedirect } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decision: { page: "platform" } as { page: string; companyId?: string },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: unknown) => ({ options }),
}));
vi.mock("@/company/rootPageDecision", () => ({
  getRootPageDecision: async () => mocks.decision,
  getPlatformRootHost: async () => "ijary.app",
}));
vi.mock("@/fns/publicBranding", () => ({ getPublicBranding: async () => null }));

import { Route } from "./index";

/** يشغّل محمّل المسار ويعيد ما رماه، أو ما أعاده إن لم يرمِ. */
async function runLoader(): Promise<unknown> {
  const loader = (Route as unknown as { options: { loader: () => Promise<unknown> } }).options
    .loader;
  try {
    return await loader();
  } catch (thrown) {
    return thrown;
  }
}

/** يعيد وجهة التحويل التي رماها المحمّل. */
function redirectTarget(result: unknown): unknown {
  expect(isRedirect(result)).toBe(true);
  return (result as { options: { to?: string } }).options.to;
}

describe("root loader routes each host", () => {
  beforeEach(() => {
    mocks.decision = { page: "platform" };
  });

  it("serves the marketing page on the platform root", async () => {
    const result = await runLoader();

    expect(isRedirect(result)).toBe(false);
    expect(result).toMatchObject({ decision: { page: "platform" }, rootHost: "ijary.app" });
  });

  it("redirects the super admin host to /platform/login", async () => {
    mocks.decision = { page: "platformSignIn" };

    expect(redirectTarget(await runLoader())).toBe("/platform/login");
  });

  it("redirects a company host without a landing page to /auth", async () => {
    mocks.decision = { page: "signIn" };

    expect(redirectTarget(await runLoader())).toBe("/auth");
  });
});
