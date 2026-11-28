import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";

/*
 * حارس خادم SMTP الذي تكتبه الشركة: يمنع توجيه الاتصال إلى الشبكة الداخلية.
 *
 * Why: a company admin types the SMTP host and port, and the server connects
 * to them (on save-and-test and on every send). Without this guard the host
 * could be `redis`, `127.0.0.1` or the cloud metadata address, and the error
 * text of a test send would map what is reachable inside the platform (SSRF).
 * Only hosts the company types go through here; the platform's own SMTP row
 * reads its host from the environment and is trusted.
 */

/** رمز الرفض حين يشير الخادم أو المنفذ إلى عنوان غير مسموح. */
export const SMTP_HOST_FORBIDDEN = "SMTP_HOST_FORBIDDEN";

/**
 * يحوّل عنوان IPv4 نصياً إلى رقم 32 بت.
 */
function ipv4ToNumber(address: string): number {
  return address.split(".").reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

/** نطاقات IPv4 المحجوبة: [بداية الشبكة، طول البادئة]. */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC 1918, Docker default bridges
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 3], // multicast and reserved, through 255.255.255.255
];

/**
 * هل يقع عنوان IPv4 داخل أحد النطاقات المحجوبة؟
 */
function isBlockedIpv4(address: string): boolean {
  const value = ipv4ToNumber(address);
  return BLOCKED_IPV4.some(([network, prefix]) => {
    const size = 2 ** (32 - prefix);
    const start = ipv4ToNumber(network);
    return value >= start && value < start + size;
  });
}

/**
 * هل العنوان (IPv4 أو IPv6) داخلي أو محجوز ولا يجوز الاتصال به؟
 *
 * IPv6 checks cover unspecified, loopback, link-local (fe80::/10), unique-local
 * (fc00::/7) and IPv4-mapped addresses, which are judged by their IPv4 part.
 */
export function isForbiddenSmtpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family !== 6) return true;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isBlockedIpv4(mapped[1]);
  if (lower === "::" || lower === "::1") return true;
  return /^fe[89ab]/.test(lower) || /^f[cd]/.test(lower);
}

/**
 * يتحقق من منفذ وخادم SMTP الذي كتبته الشركة ويعيد عنواناً عاماً واحداً للاتصال به.
 *
 * Every resolved address must be public, not just the first: a name that
 * resolves to one public and one private address would otherwise let the
 * connector pick the private one. The caller connects to the returned address
 * (pinning), so a DNS answer that changes between check and connect
 * (rebinding) cannot redirect the socket.
 */
export async function resolveSafeSmtpAddress(host: string, port: number): Promise<string> {
  if (!(ALLOWED_SMTP_PORTS as readonly number[]).includes(port)) {
    throw new Error(`${SMTP_HOST_FORBIDDEN}: port ${port} is not an SMTP port.`);
  }
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isForbiddenSmtpAddress)) {
    throw new Error(`${SMTP_HOST_FORBIDDEN}: the SMTP host points to a private address.`);
  }
  return addresses[0];
}
