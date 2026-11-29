/**
 * نص البريد البديل في SMTP يُبنى بـ stripMarkup: فواصل أسطر وكيانات مفكوكة.
 *
 * The crude `replace(/<[^>]+>/g, " ")` this replaced collapsed every line into
 * one and left `&amp;` in the text part tenants' clients show when HTML is off.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMail = vi.fn();
const createTransport = vi.fn(() => ({ sendMail }));
vi.mock("nodemailer", () => ({
  default: { createTransport },
}));

const { sendWithSmtp } = await import("@/lib/providers/smtp");
const { DELIVERY_INDETERMINATE, PROVIDER_TIMEOUT_MS } = await import("@/lib/providers/types");

beforeEach(() => {
  sendMail.mockReset().mockResolvedValue({ messageId: "m1" });
  createTransport.mockClear();
  process.env.SMTP_HOST = "smtp.test";
});

describe("sendWithSmtp text alternative", () => {
  it("keeps line breaks and decodes entities rather than flattening the HTML", async () => {
    await sendWithSmtp({
      config: { host_env: "SMTP_HOST" },
      from: "no-reply@test",
      to: ["tenant@test"],
      subject: "s",
      body: "<p>Rent &amp; service</p><p>Due: 100 KWD</p>",
    } as never);

    const text = sendMail.mock.calls[0][0].text as string;
    expect(text).toContain("Rent & service");
    expect(text).not.toContain("&amp;");
    expect(text).toMatch(/Rent & service\s*\n+\s*Due: 100 KWD/);
  });
});

describe("sendWithSmtp timeouts", () => {
  it("bounds connect plus greeting by one budget and idle time instead of nodemailer's defaults", async () => {
    await sendWithSmtp({
      config: { host_env: "SMTP_HOST" },
      from: "no-reply@test",
      to: ["tenant@test"],
      subject: "s",
      body: "<p>x</p>",
    } as never);

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        // The two timers run one after the other, so together they fit the budget.
        connectionTimeout: PROVIDER_TIMEOUT_MS / 2,
        greetingTimeout: PROVIDER_TIMEOUT_MS / 2,
        socketTimeout: PROVIDER_TIMEOUT_MS * 3,
      }),
    );
  });
});

describe("sendWithSmtp port", () => {
  it.each([
    ["587.0", 587],
    [" 0465 ", 465],
  ])("connects to the port %j parses to (%s)", async (port, expected) => {
    await sendWithSmtp({
      config: { host_env: "SMTP_HOST", port },
      from: "no-reply@test",
      to: ["tenant@test"],
      subject: "s",
      body: "<p>x</p>",
    } as never);

    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: expected }));
  });

  it.each([
    ["a fractional port", "587.5"],
    ["a JSON port that overflowed to Infinity", Infinity],
    ["a boolean port", true],
    ["an object port", {}],
    ["an array port", []],
  ])("refuses %s instead of guessing one", async (_label, port) => {
    await expect(
      sendWithSmtp({
        config: { host_env: "SMTP_HOST", port },
        from: "no-reply@test",
        to: ["tenant@test"],
        subject: "s",
        body: "<p>x</p>",
      } as never),
    ).rejects.toThrow("SMTP port is invalid.");
    expect(createTransport).not.toHaveBeenCalled();
  });
});

describe("sendWithSmtp Message-ID", () => {
  it.each([
    { from: "Danat <no-reply@danat-future.com>", key: "n-1", expected: "<n-1@danat-future.com>" },
    { from: "no-reply@danat-future.com", key: "n-1", expected: "<n-1@danat-future.com>" },
    { from: "no-reply@danat-future.com", key: undefined, expected: undefined },
    { from: "Danat", key: "n-1", expected: undefined },
  ])(
    "derives a retry-stable Message-ID from the key and sender ($from, $key)",
    async ({ from, key, expected }) => {
      // SMTP has no idempotency key; a retry that repeats the Message-ID lets
      // the recipient's mail store collapse the duplicate copy.
      await sendWithSmtp({
        config: { host_env: "SMTP_HOST" },
        from,
        to: ["tenant@test"],
        subject: "s",
        body: "<p>x</p>",
        idempotencyKey: key,
      } as never);

      expect(sendMail.mock.calls[0][0].messageId).toBe(expected);
    },
  );
});

describe("sendWithSmtp failures that may follow delivery", () => {
  /** يبني خطأ nodemailer بالكود والرسالة والحقول الإضافية كما يرميها. */
  function smtpError(message: string, code: string, extra: object = {}): Error {
    return Object.assign(new Error(message), { code, ...extra });
  }

  it.each([
    { error: smtpError("Timeout", "ETIMEDOUT"), parked: true },
    { error: smtpError("read ECONNRESET", "ESOCKET", { syscall: "read" }), parked: true },
    { error: smtpError("Connection closed unexpectedly", "ECONNECTION"), parked: true },
    { error: smtpError("Unexpected response", "EPROTOCOL"), parked: true },
    { error: smtpError("something nodemailer did not classify", "EUNKNOWN"), parked: true },
    { error: smtpError("Connection timeout", "ETIMEDOUT"), parked: false },
    { error: smtpError("Greeting never received", "ETIMEDOUT"), parked: false },
    {
      error: smtpError("connect ECONNREFUSED", "ESOCKET", { syscall: "connect" }),
      parked: false,
    },
    {
      error: smtpError("connect EADDRNOTAVAIL", "ESOCKET", { syscall: "connect" }),
      parked: false,
    },
    { error: smtpError("Invalid login", "EAUTH"), parked: false },
    { error: smtpError("Message failed: 552 too big", "EMESSAGE"), parked: false },
    {
      error: smtpError("Data command failed: 451 try later", "EPROTOCOL", { responseCode: 451 }),
      parked: false,
    },
  ])("parks every failure not proven undelivered ($error.message)", async ({ error, parked }) => {
    // A reset, a close or the idle timeout can follow an accepted DATA;
    // retrying could deliver twice. Proven refusals stay retryable.
    sendMail.mockRejectedValue(error);

    const failure = await sendWithSmtp({
      config: { host_env: "SMTP_HOST" },
      from: "no-reply@test",
      to: ["tenant@test"],
      subject: "s",
      body: "<p>x</p>",
    } as never).catch((caught: unknown) => caught);

    if (parked) expect(failure).toMatchObject({ code: DELIVERY_INDETERMINATE });
    else expect(failure).toBe(error);
  });
});
