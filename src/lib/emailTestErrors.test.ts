/**
 * يختبر مقارنة المُرسِل الذي استعمله بريد الاختبار بالمُرسِل المعروض في البطاقة.
 */
import { describe, expect, it } from "vitest";

import { sentWithOtherSettings, type EmailTestSender } from "@/lib/emailTestErrors";

const SHOWN: EmailTestSender = {
  revisionKey: "resend:3:",
  from: "Bayt <billing@bayt.test>",
  replyTo: "hello@bayt.test",
};

describe("sentWithOtherSettings", () => {
  it.each<[string, Partial<EmailTestSender>, boolean]>([
    ["the same settings", {}, false],
    ["the same address under another display name", { from: "بيت <BILLING@bayt.test>" }, false],
    [
      "the same address under a display name holding brackets",
      { from: '"Bayt <office@bayt.test>" <billing@bayt.test>' },
      false,
    ],
    ["an unknown revision", { revisionKey: null }, true],
    ["another revision with the same addresses", { revisionKey: "resend:4:" }, true],
    ["another Reply-To under the same revision", { replyTo: "office@bayt.test" }, true],
    ["another From address", { from: "Bayt <news@bayt.test>" }, true],
  ])("a test sent with %s is flagged as other settings: %s", (_case, sent, flagged) => {
    expect(sentWithOtherSettings({ ...SHOWN, ...sent }, SHOWN)).toBe(flagged);
  });
});
