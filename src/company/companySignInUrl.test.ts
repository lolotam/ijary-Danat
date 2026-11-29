import { describe, expect, it } from "vitest";

import { companySignInUrl, normalizeCompanySlug } from "@/company/companySignInUrl";

describe("normalizeCompanySlug", () => {
  it.each([
    ["a bare slug", "acme", "acme"],
    ["mixed case and spaces", "  Acme-Rentals ", "acme-rentals"],
    ["the full company address", "acme.ijary.app", "acme"],
  ])("accepts %s", (_label, input, expected) => {
    expect(normalizeCompanySlug(input, "ijary.app")).toBe(expected);
  });

  it.each([
    ["too short", "ab"],
    ["33 characters", "a".repeat(33)],
    ["a leading hyphen", "-acme"],
    ["a nested subdomain", "evil.acme"],
    ["another domain", "acme.example.com"],
    ["a path", "acme/auth"],
    ["empty input", "   "],
  ])("refuses %s", (_label, input) => {
    expect(normalizeCompanySlug(input, "ijary.app")).toBeNull();
  });
});

describe("companySignInUrl", () => {
  it("builds the company sign-in address on https without a port", () => {
    expect(companySignInUrl("acme", "ijary.app", { protocol: "https:", port: "" })).toBe(
      "https://acme.ijary.app/auth",
    );
  });

  it("keeps the local protocol and port", () => {
    expect(companySignInUrl("acme", "localhost", { protocol: "http:", port: "3000" })).toBe(
      "http://acme.localhost:3000/auth",
    );
  });
});
