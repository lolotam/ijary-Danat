/**
 * قرارات التحقق بخطوتين: شكل الرمز، فرز العوامل، بوابة الدخول، وترتيب الإيقاف.
 *
 * GoTrue is the system boundary and is faked; every decision under test is
 * the real module.
 */
import type { Factor } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mfa = vi.hoisted(() => ({
  challenge: vi.fn(),
  verify: vi.fn(),
  unenroll: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      mfa: {
        challenge: (args: unknown) => mfa.challenge(args),
        verify: (args: unknown) => mfa.verify(args),
        unenroll: (args: unknown) => mfa.unenroll(args),
      },
    },
  },
}));

const {
  disableTotpFactor,
  isSupportSessionToken,
  parseTotpCode,
  resolveSecondFactorGate,
  splitTotpFactors,
} = await import("@/auth/mfa");

/** يبني عاملاً بالحقول التي تقرؤها الوحدة فقط. */
function factor(id: string, factorType: string, status: string): Factor {
  return {
    id,
    factor_type: factorType,
    status,
    friendly_name: "IJARY",
    created_at: "2026-11-28T10:00:00Z",
    updated_at: "2026-11-28T10:00:00Z",
  } as Factor;
}

/** يبني رمز JWT غير موقّع بحمولة معيّنة، كما يقرؤه المتصفح. */
function jwtWith(claims: Record<string, unknown>): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "HS256" })}.${encode(claims)}.signature`;
}

beforeEach(() => {
  mfa.challenge.mockReset().mockResolvedValue({ data: { id: "challenge-1" }, error: null });
  mfa.verify.mockReset().mockResolvedValue({ data: {}, error: null });
  mfa.unenroll.mockReset().mockResolvedValue({ data: {}, error: null });
});

describe("parseTotpCode", () => {
  it.each([
    ["123456", "123456"],
    ["123 456", "123456"],
    [" 654321 ", "654321"],
  ])("accepts %j as %j", (raw, expected) => {
    expect(parseTotpCode(raw)).toBe(expected);
  });

  it.each(["12345", "1234567", "abcdef", "12345a", ""])("rejects %j", (raw) => {
    expect(parseTotpCode(raw)).toBeNull();
  });
});

describe("splitTotpFactors", () => {
  it("keeps TOTP factors only and separates verified from pending", () => {
    const result = splitTotpFactors([
      factor("t-verified", "totp", "verified"),
      factor("t-pending", "totp", "unverified"),
      factor("phone", "phone", "verified"),
    ]);

    expect(result.verified.map((f) => f.id)).toEqual(["t-verified"]);
    expect(result.unverified.map((f) => f.id)).toEqual(["t-pending"]);
  });
});

describe("resolveSecondFactorGate", () => {
  it("lets an account without a verified factor straight in", () => {
    expect(
      resolveSecondFactorGate({ currentLevel: "aal1", nextLevel: "aal1", supportSession: false }),
    ).toBe("pass");
  });

  it("challenges a one-factor session of an account that owns a verified factor", () => {
    expect(
      resolveSecondFactorGate({ currentLevel: "aal1", nextLevel: "aal2", supportSession: false }),
    ).toBe("challenge");
  });

  it("lets a session that already passed the second factor in", () => {
    expect(
      resolveSecondFactorGate({ currentLevel: "aal2", nextLevel: "aal2", supportSession: false }),
    ).toBe("pass");
  });

  it("never challenges a super admin's support session", () => {
    expect(
      resolveSecondFactorGate({ currentLevel: "aal1", nextLevel: "aal2", supportSession: true }),
    ).toBe("pass");
  });
});

describe("isSupportSessionToken", () => {
  it("recognises the impersonator claim of a support session", () => {
    expect(isSupportSessionToken(jwtWith({ sub: "staff-1", impersonator: "admin-1" }))).toBe(true);
  });

  it("treats an ordinary session as an ordinary session", () => {
    expect(isSupportSessionToken(jwtWith({ sub: "staff-1", aal: "aal1" }))).toBe(false);
  });

  it.each([undefined, null, "", "not-a-jwt", "a.%%%.c"])("answers false for %j", (token) => {
    expect(isSupportSessionToken(token)).toBe(false);
  });
});

describe("disableTotpFactor", () => {
  it("verifies a fresh code before removing the factor", async () => {
    await disableTotpFactor("factor-1", "123456");

    expect(mfa.verify).toHaveBeenCalledWith({
      factorId: "factor-1",
      challengeId: "challenge-1",
      code: "123456",
    });
    expect(mfa.unenroll).toHaveBeenCalledWith({ factorId: "factor-1" });
    expect(mfa.verify.mock.invocationCallOrder[0]).toBeLessThan(
      mfa.unenroll.mock.invocationCallOrder[0],
    );
  });

  it("keeps the factor when the code is refused", async () => {
    mfa.verify.mockResolvedValue({ data: null, error: new Error("Invalid TOTP code entered") });

    await expect(disableTotpFactor("factor-1", "000000")).rejects.toThrow("Invalid TOTP code");
    expect(mfa.unenroll).not.toHaveBeenCalled();
  });
});
