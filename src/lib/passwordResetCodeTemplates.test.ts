import { describe, expect, it } from "vitest";

import {
  boundedSenderName,
  isPasswordResetCodeText,
  passwordResetCodeEmail,
  passwordResetCodeWhatsApp,
  RESET_CODE_REDACTED_BODY,
  SENDER_NAME_FALLBACK,
  storedWhatsAppBody,
} from "@/lib/passwordResetCodeTemplates";

describe("password reset code email", () => {
  it("builds the Arabic RTL message with the code, its validity and the ignore notice", () => {
    const email = passwordResetCodeEmail({ locale: "ar", senderName: "دانات", code: "042913" });

    expect(email.subject).toBe("رمز إعادة تعيين كلمة المرور");
    expect(email.html).toContain('dir="rtl"');
    expect(email.html).toContain("042913");
    expect(email.html).toContain("10 دقائق");
    expect(email.html).toContain("تجاهل هذه الرسالة");
    expect(email.text).toContain("042913");
  });

  it("uses the English copy for an English account", () => {
    const email = passwordResetCodeEmail({ locale: "en", senderName: "Danat", code: "042913" });

    expect(email.subject).toBe("Your password reset code");
    expect(email.html).toContain("10 minutes");
  });

  it("escapes a company name that contains markup", () => {
    const email = passwordResetCodeEmail({
      locale: "ar",
      senderName: "<script>x</script>",
      code: "123456",
    });

    expect(email.html).not.toContain("<script>x</script>");
  });
});

describe("password reset code WhatsApp text", () => {
  it("matches the spec wording", () => {
    expect(passwordResetCodeWhatsApp({ locale: "ar", senderName: "دانات", code: "042913" })).toBe(
      "رمز إعادة تعيين كلمة المرور في دانات: 042913. صالح لمدة 10 دقائق. لا تشاركه مع أحد.",
    );
  });

  it.each(["ar", "en"] as const)("is recognised as a reset code message (%s)", (locale) => {
    const text = passwordResetCodeWhatsApp({ locale, senderName: "Danat", code: "111111" });

    expect(isPasswordResetCodeText(text)).toBe(true);
  });

  it("keeps a multiline company name on one line, so the echo is still redacted", () => {
    const text = passwordResetCodeWhatsApp({
      locale: "ar",
      senderName: "دانات\nالمستقبل\r\n  للعقارات",
      code: "042913",
    });

    expect(text).toBe(
      "رمز إعادة تعيين كلمة المرور في دانات المستقبل للعقارات: 042913. صالح لمدة 10 دقائق. لا تشاركه مع أحد.",
    );
    expect(storedWhatsAppBody(text, true)).toBe(RESET_CODE_REDACTED_BODY);
  });

  it("recognises a code text whose name slot was rewrapped across lines", () => {
    expect(
      isPasswordResetCodeText("Your password reset code for Danat\nFuture: 042913. Valid"),
    ).toBe(true);
  });

  it("does not flag an ordinary message", () => {
    expect(isPasswordResetCodeText("مرحباً، تم استلام دفعتك")).toBe(false);
    expect(isPasswordResetCodeText(null)).toBe(false);
  });

  it.each([
    "Your password reset code for the portal is on its way, check your email",
    "رمز إعادة تعيين كلمة المرور في البوابة: سيصلك قريباً",
    "Your password reset code for Danat: 1234567 is not a code",
  ])("does not flag a hand-typed text that only shares the prefix: %s", (text) => {
    expect(isPasswordResetCodeText(text)).toBe(false);
  });
});

describe("sender name bounds", () => {
  const cases = [
    ["empty", "", SENDER_NAME_FALLBACK],
    ["whitespace only", " \n\t ", SENDER_NAME_FALLBACK],
    ["200 characters", "أ".repeat(200), "أ".repeat(200)],
    ["201 characters", "ب".repeat(201), "ب".repeat(200)],
    ["very long", "Danat ".repeat(100), "Danat ".repeat(100).slice(0, 200)],
  ] as const;

  it.each(cases)("bounds a %s name to 1..200 characters", (_label, input, expected) => {
    expect(boundedSenderName(input)).toBe(expected);
  });

  const perLocale = cases.flatMap(([label, input]) =>
    (["ar", "en"] as const).map((locale) => [label, locale, input] as const),
  );

  it.each(perLocale)(
    "keeps the %s name's WhatsApp text recognisable as a code (%s)",
    (_label, locale, senderName) => {
      const text = passwordResetCodeWhatsApp({ locale, senderName, code: "042913" });

      expect(isPasswordResetCodeText(text)).toBe(true);
    },
  );

  it.each(perLocale)(
    "puts the bounded %s name in the email text (%s)",
    (_label, locale, senderName) => {
      const { text } = passwordResetCodeEmail({ locale, senderName, code: "042913" });

      expect(text).toContain(` ${boundedSenderName(senderName)}`);
    },
  );
});

describe("storedWhatsAppBody", () => {
  const codeText = passwordResetCodeWhatsApp({ locale: "en", senderName: "Danat", code: "042913" });

  it("redacts our own outbound reset code text", () => {
    expect(storedWhatsAppBody(codeText, true)).toBe(RESET_CODE_REDACTED_BODY);
  });

  it("keeps an inbound message as written even when it quotes the template", () => {
    expect(storedWhatsAppBody(codeText, false)).toBe(codeText);
  });

  it("keeps an ordinary outbound message and a missing body", () => {
    expect(storedWhatsAppBody("تم استلام دفعتك", true)).toBe("تم استلام دفعتك");
    expect(storedWhatsAppBody(null, true)).toBeNull();
  });
});
