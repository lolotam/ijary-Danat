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
    ["ESOCKET", "EADDRNOTAVAIL"],
    ["ESOCKET", "EADDRINUSE"],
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

  // Anything on an open connection may follow an accepted DATA, so it is
  // reported as possibly delivered rather than as a connection failure.
  const MAY_HAVE_DELIVERED = "may have been delivered";
  it.each([
    [
      "a reset on the open socket",
      socketError("ESOCKET", "ECONNRESET", "read"),
      MAY_HAVE_DELIVERED,
    ],
    [
      "a reset reported during connect",
      socketError("ESOCKET", "ECONNRESET", "connect"),
      MAY_HAVE_DELIVERED,
    ],
    [
      "a refusal text with no connect syscall",
      Object.assign(new Error("connect ECONNREFUSED 93.184.215.14:587"), {
        code: "ESOCKET",
        command: "CONN",
      }),
      MAY_HAVE_DELIVERED,
    ],
    [
      "the idle socket timeout",
      Object.assign(new Error("Timeout"), { code: "ETIMEDOUT", command: "CONN" }),
      MAY_HAVE_DELIVERED,
    ],
    [
      "a close after the greeting",
      Object.assign(new Error("Connection closed unexpectedly"), {
        code: "ECONNECTION",
        command: "CONN",
      }),
      MAY_HAVE_DELIVERED,
    ],
    [
      "an authentication failure",
      Object.assign(new Error("Invalid login"), { code: "EAUTH", command: "AUTH PLAIN" }),
      "Invalid login",
    ],
  ])("never resends on another address after %s", async (_label, error, reported) => {
    sendMail.mockRejectedValueOnce(error);
    sendMail.mockResolvedValueOnce({ messageId: "duplicate" });

    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow(reported);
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
  /** مؤقّتا الاتصال والتحية اللذان أُعطيا لمحاولة. */
  type Timers = { host: string; connectionTimeout: number; greetingTimeout: number };

  /** يعيد مؤقّتات كل محاولة اتصال بالترتيب. */
  function attemptTimers(): Timers[] {
    return createTransport.mock.calls.map(([options]) => options as unknown as Timers);
  }

  /**
   * يحاكي عنواناً يتّصل قبيل انتهاء مؤقّت الاتصال ثم لا يرسل التحية أبداً،
   * فيستهلك مؤقّتيه كاملين على الساعة الوهمية قبل أن يفشل كما يفشل nodemailer.
   */
  function silentAfterConnect(host: string): Promise<never> {
    const timers = attemptTimers().find((options) => options.host === host)!;
    return new Promise((_resolve, reject) => {
      setTimeout(
        () =>
          reject(
            Object.assign(new Error("Greeting never received"), {
              code: "ETIMEDOUT",
              command: "CONN",
            }),
          ),
        timers.connectionTimeout - 1 + timers.greetingTimeout,
      );
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("still tries the second address after the first spends its full configured timers", async () => {
    sendMail.mockImplementationOnce(silentAfterConnect);
    sendMail.mockResolvedValueOnce({ messageId: "m2" });
    const started = Date.now();

    const sent = sendWithSmtp(MESSAGE);
    await vi.runAllTimersAsync();

    await expect(sent).resolves.toEqual({ messageId: "m2" });
    expect(attemptedHosts()).toEqual(["93.184.215.14", "93.184.215.15"]);
    const [first, second] = attemptTimers();
    // The first of two addresses may use half the budget, connect and greeting together.
    expect(first.connectionTimeout + first.greetingTimeout).toBeLessThanOrEqual(
      SMTP_FAILOVER_BUDGET_MS / 2,
    );
    // The last address gets what is left, and the whole send stays inside the budget.
    const left = SMTP_FAILOVER_BUDGET_MS - (first.connectionTimeout - 1 + first.greetingTimeout);
    expect(second.connectionTimeout + second.greetingTimeout).toBe(left);
    expect(Date.now() - started).toBeLessThan(SMTP_FAILOVER_BUDGET_MS);
  });

  it("never lets connect plus greeting of every attempt exceed the shared budget", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
      { address: "93.184.215.15", family: 4 },
      { address: "93.184.215.16", family: 4 },
    ]);
    sendMail.mockImplementation(silentAfterConnect);
    const started = Date.now();

    const sent = sendWithSmtp(MESSAGE).catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect(await sent).toMatchObject({ message: "Greeting never received" });
    expect(attemptedHosts()).toHaveLength(3);
    expect(Date.now() - started).toBeLessThanOrEqual(SMTP_FAILOVER_BUDGET_MS);
  });
});

describe("isPreGreetingConnectionError", () => {
  it.each([
    ["rejects a bare Node reset even with the connect syscall", "ECONNRESET", false],
    ["accepts a bare Node refusal from connect", "ECONNREFUSED", true],
    ["accepts a local address that cannot be bound", "EADDRNOTAVAIL", true],
  ])("%s", (_label, nodeCode, expected) => {
    const error = Object.assign(new Error(`connect ${nodeCode} 1.2.3.4:25`), {
      code: nodeCode,
      syscall: "connect",
    });
    expect(isPreGreetingConnectionError(error)).toBe(expected);
  });

  it.each([
    ["getaddrinfo", "ENOTFOUND", true],
    ["getaddrinfo", "EAI_AGAIN", true],
    ["write", "EADDRNOTAVAIL", false],
  ])("on syscall %s treats %s as never connected=%s", (syscall, nodeCode, expected) => {
    const error = Object.assign(new Error(`${syscall} ${nodeCode} smtp.company.test`), {
      code: "ESOCKET",
      syscall,
    });
    expect(isPreGreetingConnectionError(error)).toBe(expected);
  });
});
