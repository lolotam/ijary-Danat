import { describe, expect, it } from "vitest";

import { maskEmail, maskPhone } from "@/auth/maskDestination";

describe("maskEmail", () => {
  it("keeps the first letter and the whole domain, lowercased", () => {
    expect(maskEmail("  Waleed@Gmail.com ")).toBe("w***@gmail.com");
  });

  it.each(["", "no-at-sign", "@gmail.com", "user@"])("hides a malformed address %j", (value) => {
    expect(maskEmail(value)).toBe("***");
  });
});

describe("maskPhone", () => {
  it("keeps only the last four digits", () => {
    expect(maskPhone("51234567")).toBe("****4567");
  });

  it("masks a formatted number exactly like its bare digits", () => {
    expect(maskPhone("+965 5123-4567")).toBe(maskPhone("96551234567"));
  });
});
