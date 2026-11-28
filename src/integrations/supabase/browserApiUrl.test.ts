import { describe, expect, it } from "vitest";

import { resolveBrowserApiUrl, sessionStorageKey } from "./browserApiUrl";

const API = "https://api.ijary.app";

describe("resolveBrowserApiUrl", () => {
  it.each([
    ["https://danat-future.ijary.app", "https://danat-future.ijary.app"],
    ["https://admin.ijary.app", "https://admin.ijary.app"],
    ["https://ijary.app", "https://ijary.app"],
  ])("page on %s calls its own origin, so no CORS preflight", (page, expected) => {
    expect(resolveBrowserApiUrl(API, page)).toBe(expected);
  });

  it.each([
    "https://rentals.example.com",
    "https://evil-ijary.app",
    "http://danat-future.ijary.app",
    "http://localhost:3000",
  ])("page on %s keeps the configured API URL", (page) => {
    expect(resolveBrowserApiUrl(API, page)).toBe(API);
  });

  it("local dev API with no parent domain is never replaced", () => {
    expect(resolveBrowserApiUrl("http://localhost:54321", "http://localhost:3000")).toBe(
      "http://localhost:54321",
    );
  });
});

describe("sessionStorageKey", () => {
  it("keeps the key users already have stored, whatever host serves the page", () => {
    expect(sessionStorageKey(API)).toBe("sb-api-auth-token");
  });
});
