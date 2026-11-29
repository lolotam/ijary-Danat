import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

const sendMail = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-start", async () =>
  (await import("./dispatchNotification.testkit")).tanstackStartModule(),
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/company/requestCompany.server", async () =>
  (await import("./dispatchNotification.testkit")).requestCompanyModule(),
);
vi.mock("@/company/companyClient.server", async () =>
  (await import("./dispatchNotification.testkit")).companyClientModule(),
);
// Company-typed SMTP hosts are resolved before connecting (SSRF guard);
// the fixture hosts do not exist, so DNS answers with one public address.
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.215.14", family: 4 }],
}));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) } }));

import { DELIVERY_INDETERMINATE } from "@/lib/providers/types";

import { dispatchNotificationRecord } from "./dispatchNotification.server";
import {
  db,
  RESEND,
  resetDispatchFixtures,
  restoreDispatchFixtures,
  SMTP,
} from "./dispatchNotification.testkit";

const RESEND_REFUSES = () =>
  new Response(JSON.stringify({ name: "validation_error", message: "domain not verified" }), {
    status: 403,
  });

/** The SMTP error nodemailer raises when the server stops answering mid-send. */
function smtpMidSendTimeout(): Error {
  return Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
}

/**
 * عقد اختيار مُرسِل البريد الواحد للشركة (A3 / الترحيل 344):
 * الشركة تختار مزوّداً واحداً (`platform` أو `resend` أو `smtp`) ولا يوجد
 * تراجع صامت بين مزوّد خاص وآخر أو إلى المنصة.
 */
describe("single-provider email option (no cross-provider fallback)", () => {
  beforeEach(() => {
    resetDispatchFixtures();
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: "smtp-1" });
  });
  afterEach(restoreDispatchFixtures);

  it("sends through SMTP alone when email_sending_option is smtp and succeeds", async () => {
    db.companyEmailOption = "smtp";
    db.providers = [RESEND, SMTP];

    const result = await dispatchNotificationRecord("n-1");

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result.state).toBe("sent");
    expect(result.provider).toBe("smtp");
    expect(result.sender_address).toBe(SMTP.from_email);
  });

  it("fails without falling back to SMTP when email_sending_option is resend and Resend refuses", async () => {
    db.companyEmailOption = "resend";
    db.providers = [RESEND, SMTP];
    vi.mocked(globalThis.fetch).mockResolvedValue(RESEND_REFUSES());

    const result = await dispatchNotificationRecord("n-1");

    expect(sendMail).not.toHaveBeenCalled();
    expect(result.state).toBe("failed");
    expect(result.failure_reason).toMatch(/domain not verified/);
  });

  it("does not fall back when Resend times out, since it may have delivered", async () => {
    db.companyEmailOption = "resend";
    db.providers = [RESEND, SMTP];
    vi.mocked(globalThis.fetch).mockRejectedValue(
      new DOMException("The operation timed out.", "TimeoutError"),
    );

    const result = await dispatchNotificationRecord("n-1");

    expect(sendMail).not.toHaveBeenCalled();
    expect(result.state).toBe("failed");
  });

  it("does not fall back when SMTP stops answering mid-send", async () => {
    db.companyEmailOption = "smtp";
    db.providers = [RESEND, SMTP];
    sendMail.mockRejectedValue(smtpMidSendTimeout());

    const result = await dispatchNotificationRecord("n-1");

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result.state).toBe("failed");
    expect(result.error_code).toBe(DELIVERY_INDETERMINATE);
  });

  it("fails without falling back to SMTP or platform when own resend has no from_email", async () => {
    db.companyEmailOption = "resend";
    db.providers = [{ ...RESEND, from_email: null }, SMTP];

    const result = await dispatchNotificationRecord("n-1");

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
    expect(result.state).toBe("failed");
    expect(result.failure_reason).toMatch(/sender address is not configured/i);
  });
});
