import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RECOVERY_CODE_ALPHABET,
  generateRecoveryCodes,
  hashRecoveryCode,
  normaliseRecoveryCode,
  readRecoveryPepper,
} from "./mfaRecoveryCode.server";

describe("mfaRecoveryCode.server", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("generates 10 unique codes in XXXX-XXXX format using only the unambiguous alphabet", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);

    const allowed = new Set(RECOVERY_CODE_ALPHABET);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const stripped = code.replace("-", "");
      for (const ch of stripped) {
        expect(allowed.has(ch)).toBe(true);
      }
      expect(stripped).not.toMatch(/[01OI]/);
    }
  });

  it("supports custom counts and rejects negative or non-integer counts", () => {
    expect(generateRecoveryCodes(0)).toEqual([]);
    expect(generateRecoveryCodes(3)).toHaveLength(3);
    expect(() => generateRecoveryCodes(-1)).toThrow(RangeError);
    expect(() => generateRecoveryCodes(1.5)).toThrow(RangeError);
  });

  it("normalises lowercase, dashes, spaces, and punctuation", () => {
    expect(normaliseRecoveryCode(" abcd-ef23 ")).toBe("ABCDEF23");
    expect(normaliseRecoveryCode("ab cd:ef_23!")).toBe("ABCDEF23");
  });

  it("produces a stable HMAC-SHA256 hex digest for the same pepper and a different one for another pepper", () => {
    const first = hashRecoveryCode("ABCDEF23", "pepper-one");
    const second = hashRecoveryCode("ABCDEF23", "pepper-one");
    const other = hashRecoveryCode("ABCDEF23", "pepper-two");

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(second);
    expect(first).not.toBe(other);
  });

  it("reads MFA_RECOVERY_CODE_PEPPER and throws when missing or blank", () => {
    vi.stubEnv("MFA_RECOVERY_CODE_PEPPER", "");
    expect(() => readRecoveryPepper()).toThrow("MFA_RECOVERY_CODE_PEPPER");

    vi.stubEnv("MFA_RECOVERY_CODE_PEPPER", "   ");
    expect(() => readRecoveryPepper()).toThrow("MFA_RECOVERY_CODE_PEPPER");

    vi.stubEnv("MFA_RECOVERY_CODE_PEPPER", "secret-pepper-value");
    expect(readRecoveryPepper()).toBe("secret-pepper-value");
  });
});
