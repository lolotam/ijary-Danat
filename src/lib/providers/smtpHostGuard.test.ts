/**
 * يثبت أن خادم SMTP الذي تكتبه الشركة لا يصل إلى الشبكة الداخلية للمنصة (SSRF).
 *
 * Regression for the 2026-11-28 review finding on the company "own SMTP"
 * option: the host and port were used as typed, so a test send could probe
 * internal services and read reachability back from the error text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { lookup, createTransport } = vi.hoisted(() => ({
  lookup: vi.fn(),
  createTransport: vi.fn(() => ({ sendMail: vi.fn(async () => ({ messageId: "m1" })) })),
}));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("nodemailer", () => ({ default: { createTransport } }));

const { isForbiddenSmtpAddress, isRefusedSmtpHost, resolveSafeSmtpAddresses } =
  await import("@/lib/providers/smtpHostGuard.server");
const { sendWithSmtp } = await import("@/lib/providers/smtp");
const { DECRYPTED_SECRET_KEY } = await import("@/lib/providers/types");

beforeEach(() => {
  lookup.mockReset();
  createTransport.mockClear();
});

describe("isForbiddenSmtpAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["10.1.2.3", true],
    ["172.17.0.2", true],
    ["172.31.255.255", true],
    ["192.168.1.10", true],
    ["169.254.169.254", true],
    ["100.64.0.1", true],
    ["203.0.113.10", true],
    ["0.0.0.0", true],
    ["255.255.255.255", true],
    ["::1", true],
    ["::", true],
    ["fe80::1", true],
    ["fd12:3456::1", true],
    ["::ffff:127.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["0:0:0:0:0:0:0:1", true],
    ["::0:1", true],
    ["64:ff9b::7f00:1", true],
    ["2002:7f00:1::1", true],
    ["2001:0:4136:e378::1", true],
    ["FE80::1", true],
    ["ff02::1", true],
    ["not-an-ip", true],
    ["172.32.0.1", false],
    ["8.8.8.8", false],
    ["2a00:1450:4001::1", false],
  ])("%s forbidden=%s", (address, forbidden) => {
    expect(isForbiddenSmtpAddress(address)).toBe(forbidden);
  });
});

describe("isRefusedSmtpHost", () => {
  it.each([
    ["127.0.0.1", true],
    ["::ffff:10.0.0.1", true],
    ["fe80::1%eth0", true],
    ["93.184.215.14", false],
    ["2606:2800:220:1::1", false],
    // Not literals: DNS decides these when the message is sent, never here.
    ["smtp.company.test", false],
    ["localhost", false],
    ["127.1", false],
    // A colon never appears in a DNS name, so these can only be refused.
    ["1::2::3", true],
    ["smtp.company.test:587", true],
  ])("judges %j refused=%s without a DNS lookup", (host, refused) => {
    expect(isRefusedSmtpHost(host)).toBe(refused);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("resolveSafeSmtpAddresses", () => {
  it("returns every public address a host resolves to, in DNS order", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
      { address: "2a00:1450:4001::1", family: 6 },
    ]);
    await expect(resolveSafeSmtpAddresses("smtp.company.test", 587)).resolves.toEqual([
      "93.184.215.14",
      "2a00:1450:4001::1",
    ]);
  });

  it("refuses a name with any private answer, even beside a public one", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    await expect(resolveSafeSmtpAddresses("mixed.company.test", 587)).rejects.toThrow(
      "SMTP_HOST_FORBIDDEN",
    );
  });

  it.each(["127.0.0.1", "1::2::3"])("refuses %j without a DNS lookup", async (host) => {
    await expect(resolveSafeSmtpAddresses(host, 25)).rejects.toThrow("SMTP_HOST_FORBIDDEN");
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([6379, 5432, 80])("refuses non-SMTP port %i", async (port) => {
    await expect(resolveSafeSmtpAddresses("93.184.215.14", port)).rejects.toThrow(
      "SMTP_HOST_FORBIDDEN",
    );
  });
});

describe("sendWithSmtp with a company-typed host", () => {
  it("never opens a connection to an internal service name", async () => {
    lookup.mockResolvedValue([{ address: "172.18.0.4", family: 4 }]);
    await expect(
      sendWithSmtp({
        config: { host: "redis", port: "587", [DECRYPTED_SECRET_KEY]: "pw" },
        from: "a@company.test",
        to: ["b@company.test"],
        subject: "s",
        body: "<p>x</p>",
      } as never),
    ).rejects.toThrow("SMTP_HOST_FORBIDDEN");
    expect(createTransport).not.toHaveBeenCalled();
  });

  it.each([
    [587, { secure: false, requireTLS: true }],
    [2525, { secure: false, requireTLS: true }],
    [465, { secure: true, requireTLS: false }],
  ])("port %i pins the vetted address and never falls back to plaintext", async (port, tls) => {
    lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
    await sendWithSmtp({
      config: { host: "smtp.company.test", port: String(port), [DECRYPTED_SECRET_KEY]: "pw" },
      from: "a@company.test",
      to: ["b@company.test"],
      subject: "s",
      body: "<p>x</p>",
    } as never);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "93.184.215.14",
        tls: { servername: "smtp.company.test" },
        ...tls,
      }),
    );
  });
  it("authenticates with the saved password verbatim, edge spaces included", async () => {
    lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
    await sendWithSmtp({
      config: {
        host: "smtp.company.test",
        port: "587",
        user: "mailer",
        [DECRYPTED_SECRET_KEY]: " pass word ",
      },
      from: "a@company.test",
      to: ["b@company.test"],
      subject: "s",
      body: "<p>x</p>",
    } as never);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { user: "mailer", pass: " pass word " } }),
    );
  });

  it("treats a whitespace-only saved password as no password at all", async () => {
    lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
    await expect(
      sendWithSmtp({
        config: {
          host: "smtp.company.test",
          port: "587",
          user: "mailer",
          [DECRYPTED_SECRET_KEY]: "   ",
        },
        from: "a@company.test",
        to: ["b@company.test"],
        subject: "s",
        body: "<p>x</p>",
      } as never),
    ).rejects.toThrow("A platform credential can only be sent to the platform's own endpoint.");
    expect(createTransport).not.toHaveBeenCalled();
  });
});
