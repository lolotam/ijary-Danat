import { describe, expect, it, test, vi } from "vitest";

import { runWithHostContext, type HostResolution } from "@/company/requestCompany.server";

/**
 * يستبدل إطار دوال الخادم باستدعاء مباشر للمعالج داخل العملية نفسها.
 */
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({ handler: (handler: () => unknown) => handler }),
}));

import { getHostSignInPath, signInPathForHost } from "@/company/hostSignIn";

const ADMIN_HOST: HostResolution = {
  kind: "platform_admin",
  host: "admin.ijary.app",
  company: null,
};

describe("signInPathForHost names the staff sign-in each host serves", () => {
  test.each([
    ["the super admin host signs in on the panel page", "platform_admin", "/platform/login"],
    ["the platform root sends sign-in to its company address entry", "platform_root", "/"],
    ["a company host signs staff in at /auth", "company", "/auth"],
    ["an unknown host keeps the company sign-in path", "unknown", "/auth"],
  ] as const)("%s", (_scenario, kind, expected) => {
    expect(signInPathForHost(kind)).toBe(expected);
  });
});

describe("getHostSignInPath reads the request host", () => {
  it("gives the reset-password page /platform/login on the super admin host", async () => {
    const path = await runWithHostContext(ADMIN_HOST, () => getHostSignInPath());

    expect(path).toBe("/platform/login");
  });
});
