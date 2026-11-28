/**
 * يثبت أن الإرسال عبر خادم SMTP الذي كتبته الشركة ينتقل إلى العنوان الموثَّق التالي
 * فقط حين يثبت الخطأ أن الاتصال لم يُفتح أو لم يصل للتحية، ضمن مهلة كلية واحدة.
 *
 * Regression for the PR A review findings: pinning to `addresses[0]` lost
 * nodemailer's own multi-record fallback, a reset after DATA must never be
 * resent elsewhere, and failover must not stack one timeout per address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lookup, createTransport, sendMail } = vi.hoisted(() => {
  const sendMail = vi.fn();
  return {
    lookup: vi.fn(),
    sendMail,
    createTransport: vi.fn((options: { host: string }) => ({
      sendMail: () => sendMail(options.host),
    })),
  };
});
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("nodemailer", () => ({ default: { createTransport } }));

const { sendWithSmtp, isPreGreetingConnectionError, SMTP_FAILOVER_BUDGET_MS } =
  await import("@/lib/providers/smtp");
const { DECRYPTED_SECRET_KEY } = await import("@/lib/providers/types");

const MESSAGE = {
  config: { host: "smtp.company.test", port: "587", user: "u", [DECRYPTED_SECRET_KEY]: "pw" },
  from: "a@company.test",
  to: ["b@company.test"],
  subject: "s",
  body: "<p>x</p>",
} as never;

/**
 * يبني خطأ مقبس بصيغة nodemailer 9.1.1: رمزه الخاص يغطّي رمز Node، وأمر `CONN`،
 * ونصّ خطأ Node و`syscall` كما يتركهما `_formatError`.
 */
function socketError(code: string, nodeCode: string, syscall: string): Error {
  return Object.assign(new Error(`${syscall} ${nodeCode} 93.184.215.14:587`), {
    code,
    command: "CONN",
    syscall,
  });
}

/** يعيد عناوين `host` التي فُتح عليها اتصال، بالترتيب. */
function attemptedHosts(): string[] {
  return createTransport.mock.calls.map(([options]) => options.host);
}

beforeEach(() => {
  lookup.mockReset();
  createTransport.mockClear();
  sendMail.mockReset();
  lookup.mockResolvedValue([
    { address: "93.184.215.14", family: 4 },
    { address: "93.184.215.15", family: 4 },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sendWithSmtp failover across vetted addresses", () => {
  it.each([
    ["ESOCKET", "ECONNREFUSED"],
    ["ESOCKET", "EHOSTUNREACH"],
    ["ECONNECTION", "ENETUNREACH"],
  ])("moves to the second address after %s (%s) on connect", async (code, nodeCode) => {
    sendMail.mockRejectedValueOnce(socketError(code, nodeCode, "connect"));
    sendMail.mockResolvedValueOnce({ messageId: "m2" });

    await expect(sendWithSmtp(MESSAGE)).resolves.toEqual({ messageId: "m2" });

    expect(createTransport.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ host: "93.184.215.14", tls: { servername: "smtp.company.test" } }),
      expect.objectContaining({ host: "93.184.215.15", tls: { servername: "smtp.company.test" } }),
    ]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each(["Connection timeout", "Greeting never received"])(
    "moves on after the connect-phase timeout %j",
    async (text) => {
      sendMail.mockRejectedValueOnce(
        Object.assign(new Error(text), { code: "ETIMEDOUT", command: "CONN" }),
      );
      sendMail.mockResolvedValueOnce({ messageId: "m2" });
      await expect(sendWithSmtp(MESSAGE)).resolves.toEqual({ messageId: "m2" });
    },
  );

  it.each([
    ["a reset on the open socket", socketError("ESOCKET", "ECONNRESET", "read")],
    ["a reset reported during connect", socketError("ESOCKET", "ECONNRESET", "connect")],
    [
      "a refusal text with no connect syscall",
      Object.assign(new Error("connect ECONNREFUSED 93.184.215.14:587"), {
        code: "ESOCKET",
        command: "CONN",
      }),
    ],
    [
      // Reported as possibly delivered, never as a connection failure.
      "the idle socket timeout",
      Object.assign(new Error("Timeout"), { code: "ETIMEDOUT", command: "CONN" }),
      "may have been delivered",
    ],
    [
      "a close after the greeting",
      Object.assign(new Error("Connection closed unexpectedly"), {
        code: "ECONNECTION",
        command: "CONN",
      }),
    ],
    [
      "an authentication failure",
      Object.assign(new Error("Invalid login"), { code: "EAUTH", command: "AUTH PLAIN" }),
    ],
  ])("never resends on another address after %s", async (_label, error, reported?: string) => {
    sendMail.mockRejectedValueOnce(error);
    sendMail.mockResolvedValueOnce({ messageId: "duplicate" });

    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow(reported ?? error.message);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("reports the last connection error when every address refuses", async () => {
    sendMail.mockRejectedValue(socketError("ESOCKET", "ECONNREFUSED", "connect"));
    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow("ECONNREFUSED");
    expect(createTransport).toHaveBeenCalledTimes(2);
  });

  it("tries a vetted address DNS returned twice only once", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
      { address: "93.184.215.14", family: 4 },
      { address: "93.184.215.15", family: 4 },
    ]);
    sendMail.mockRejectedValue(socketError("ESOCKET", "ECONNREFUSED", "connect"));

    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow("ECONNREFUSED");
    expect(attemptedHosts()).toEqual(["93.184.215.14", "93.184.215.15"]);
  });
});

describe("sendWithSmtp shared failover deadline", () => {
  it("caps each attempt's timers at what is left and stops once the budget is spent", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
      { address: "93.184.215.15", family: 4 },
      { address: "93.184.215.16", family: 4 },
    ]);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timeout = Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" });
    // The first address burns 60% of the budget, the second the rest.
    sendMail.mockImplementationOnce(async () => {
      now += SMTP_FAILOVER_BUDGET_MS * 0.6;
      throw timeout;
    });
    sendMail.mockImplementationOnce(async () => {
      now += SMTP_FAILOVER_BUDGET_MS * 0.4;
      throw timeout;
    });

    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow("Connection timeout");

    expect(attemptedHosts()).toEqual(["93.184.215.14", "93.184.215.15"]);
    const [first, second] = createTransport.mock.calls.map(
      ([options]) => options,
    ) as unknown as Array<{
      connectionTimeout: number;
      greetingTimeout: number;
    }>;
    expect(first.connectionTimeout).toBe(SMTP_FAILOVER_BUDGET_MS);
    expect(second).toMatchObject({
      connectionTimeout: SMTP_FAILOVER_BUDGET_MS * 0.4,
      greetingTimeout: SMTP_FAILOVER_BUDGET_MS * 0.4,
    });
  });
});

describe("isPreGreetingConnectionError", () => {
  it.each([
    ["rejects a bare Node reset even with the connect syscall", "ECONNRESET", false],
    ["accepts a bare Node refusal from connect", "ECONNREFUSED", true],
  ])("%s", (_label, nodeCode, expected) => {
    const error = Object.assign(new Error(`connect ${nodeCode} 1.2.3.4:25`), {
      code: nodeCode,
      syscall: "connect",
    });
    expect(isPreGreetingConnectionError(error)).toBe(expected);
  });
});
