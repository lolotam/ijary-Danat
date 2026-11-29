import { describe, expect, it } from "vitest";

import { effectiveSmtpPort, parseSmtpPort, toInternationalDigits } from "./types";

describe("toInternationalDigits", () => {
  it.each([
    { stored: "55433488", delivered: "96555433488" },
    { stored: "66399093", delivered: "96566399093" },
    { stored: "97550232", delivered: "96597550232" },
    { stored: "5012-3456", delivered: "96550123456" },
  ])("defaults the bare Kuwaiti mobile $stored to 965", ({ stored, delivered }) => {
    // Regression, 2026-09-01: tenants' numbers are stored as bare 8-digit
    // locals, and refusing them silently failed every WhatsApp leg — the KNET
    // link send and the user-credentials automation both died on this.
    expect(toInternationalDigits(stored)).toBe(delivered);
  });

  it("keeps an already-international number untouched", () => {
    expect(toInternationalDigits("+965 5012 3456")).toBe("96550123456");
    expect(toInternationalDigits("+201001234567")).toBe("201001234567");
  });

  it("does not double the prefix when 965 is already there", () => {
    expect(toInternationalDigits("96555433488")).toBe("96555433488");
  });

  it.each(["1234567", "23456789", "0"])(
    "still refuses %s — no Kuwaiti mobile shape, no guessing",
    (stored) => {
      // 8 digits starting with 2 is a landline pattern, and short fragments
      // could belong to any country; assuming 965 would misdeliver.
      expect(() => toInternationalDigits(stored)).toThrow(/international format/i);
    },
  );

  it("refuses an empty recipient", () => {
    expect(() => toInternationalDigits("  ")).toThrow(/empty/i);
  });
});

describe("effectiveSmtpPort (shared rule with migration 344's backfill)", () => {
  it.each([
    [{ port: 465 }, 465],
    [{ port: "\t2525\n" }, 2525],
    [{}, 587],
    [{ port: "\t", port_env: "SMTP_PORT" }, null],
    [{ port_env: "SMTP_PORT" }, null],
    [{ port: "587abc" }, null],
    [{ port: 587.5 }, null],
    [{ port: "587.0" }, 587],
    [{ port: " 0587 " }, 587],
    [{ port: "9".repeat(400) }, null],
    // A JSON number too long for a double parses to Infinity: written, but invalid.
    [{ port: Infinity }, null],
    // Present but of no port type: invalid. Only a missing key or JSON null is absent.
    [{ port: true }, null],
    [{ port: {} }, null],
    [{ port: [] }, null],
    [{ port: null }, 587],
  ])("reads %j as %s", (config, expected) => {
    expect(effectiveSmtpPort(config)).toBe(expected);
  });

  // The stored jsonb reaches the runtime as JSON text; the backfill test feeds
  // the same texts to migration 344, so both must reach the same port.
  it.each([
    ['{"port":587.00000000000001}', 587],
    ['{"port":587.5}', null],
    // Underflows to port 0, which the allowlist refuses, as the backfill does.
    ['{"port":1e-400}', 0],
    [`{"port":${"9".repeat(400)}}`, null],
  ])("reads the stored JSON text %s as %s", (text, expected) => {
    expect(effectiveSmtpPort(JSON.parse(text))).toBe(expected);
  });
});

describe("parseSmtpPort (one rule for the resolver, the transport and the backfill)", () => {
  it.each([
    [587, 587],
    ["587", 587],
    ["587.0", 587],
    ["587.000", 587],
    ["0587", 587],
    ["000", 0],
    ["587.5", null],
    ["1e3", null],
    [-587, null],
    ["", null],
    ["9".repeat(400), null],
    [Number("9".repeat(400)), null],
    [null, null],
  ])("parses %j as %s", (value, expected) => {
    expect(parseSmtpPort(value)).toBe(expected);
  });
});
