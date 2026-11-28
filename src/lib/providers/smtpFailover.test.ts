/**
 * يثبت أن الإرسال عبر خادم SMTP الذي كتبته الشركة ينتقل إلى العنوان الموثَّق التالي
 * فقط حين يفشل الاتصال قبل تحية الخادم، دون إعادة حلّ الاسم.
 *
 * Regression for the PR A review finding: pinning to `addresses[0]` lost
 * nodemailer's own multi-record fallback.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const { sendWithSmtp } = await import("@/lib/providers/smtp");
const { DECRYPTED_SECRET_KEY } = await import("@/lib/providers/types");

const MESSAGE = {
  config: { host: "smtp.company.test", port: "587", user: "u", [DECRYPTED_SECRET_KEY]: "pw" },
  from: "a@company.test",
  to: ["b@company.test"],
  subject: "s",
  body: "<p>x</p>",
} as never;

/** يبني خطأ اتصال بصيغة nodemailer: رمزه الخاص، وأمر `CONN`، ونصّ خطأ Node. */
function socketError(code: string, nodeCode: string): Error {
  return Object.assign(new Error(`connect ${nodeCode} 93.184.215.14:587`), {
    code,
    command: "CONN",
  });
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

describe("sendWithSmtp failover across vetted addresses", () => {
  it.each([
    ["ESOCKET", "ECONNREFUSED"],
    ["ESOCKET", "EHOSTUNREACH"],
    ["ECONNECTION", "ENETUNREACH"],
  ])("moves to the second address after %s (%s) on the first", async (code, nodeCode) => {
    sendMail.mockRejectedValueOnce(socketError(code, nodeCode));
    sendMail.mockResolvedValueOnce({ messageId: "m2" });

    await expect(sendWithSmtp(MESSAGE)).resolves.toEqual({ messageId: "m2" });

    expect(createTransport.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ host: "93.184.215.14", tls: { servername: "smtp.company.test" } }),
      expect.objectContaining({ host: "93.184.215.15", tls: { servername: "smtp.company.test" } }),
    ]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("moves on after a connection timeout before the greeting", async () => {
    sendMail.mockRejectedValueOnce(
      Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT", command: "CONN" }),
    );
    sendMail.mockResolvedValueOnce({ messageId: "m2" });
    await expect(sendWithSmtp(MESSAGE)).resolves.toEqual({ messageId: "m2" });
  });

  it("never retries another address after the server greeted (authentication failure)", async () => {
    sendMail.mockRejectedValueOnce(
      Object.assign(new Error("Invalid login"), { code: "EAUTH", command: "AUTH PLAIN" }),
    );
    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow("Invalid login");
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("reports the last connection error when every address refuses", async () => {
    sendMail.mockRejectedValue(socketError("ESOCKET", "ECONNREFUSED"));
    await expect(sendWithSmtp(MESSAGE)).rejects.toThrow("ECONNREFUSED");
    expect(createTransport).toHaveBeenCalledTimes(2);
  });
});
