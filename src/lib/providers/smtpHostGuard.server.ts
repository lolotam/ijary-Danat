import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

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

/** نطاقات IPv4 المحجوبة: [بداية الشبكة، طول البادئة]. */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC 1918, Docker default bridges
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 3], // multicast and reserved, through 255.255.255.255
];

/**
 * نطاقات IPv6 المحجوبة داخل النطاق العالمي `2000::/3`.
 *
 * Each of these wraps or reaches an IPv4 address (6to4, Teredo, NAT64) or is
 * reserved, so it could tunnel back to a private IPv4 target.
 */
const BLOCKED_GLOBAL_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23], // IETF special-purpose, includes Teredo 2001::/32
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
];

/**
 * يبني قائمتي الحجب والسماح؛ المقارنة رقمية فكل كتابة للعنوان نفسه تُلتقط.
 *
 * IPv6 is allow-listed (global unicast only), so loopback, unspecified,
 * link-local, unique-local, multicast, IPv4-mapped (`::ffff:0:0/96`) and NAT64
 * (`64:ff9b::/96`) are refused without having to list them.
 */
function buildAddressLists(): { blocked: BlockList; globalIpv6: BlockList } {
  const blocked = new BlockList();
  for (const [network, prefix] of BLOCKED_IPV4) blocked.addSubnet(network, prefix, "ipv4");
  for (const [network, prefix] of BLOCKED_GLOBAL_IPV6) blocked.addSubnet(network, prefix, "ipv6");
  const globalIpv6 = new BlockList();
  globalIpv6.addSubnet("2000::", 3, "ipv6");
  return { blocked, globalIpv6 };
}

const ADDRESS_LISTS = buildAddressLists();

/**
 * هل العنوان (IPv4 أو IPv6) داخلي أو محجوز ولا يجوز الاتصال به؟
 */
export function isForbiddenSmtpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return ADDRESS_LISTS.blocked.check(address, "ipv4");
  if (family !== 6) return true;
  if (!ADDRESS_LISTS.globalIpv6.check(address, "ipv6")) return true;
  return ADDRESS_LISTS.blocked.check(address, "ipv6");
}

/**
 * هل يرفض الحارس هذا الخادم المكتوب عند كل إرسال مهما أجاب DNS؟ بلا استعلام DNS.
 *
 * Two kinds of host are refused before any lookup: an IP literal in a
 * forbidden range, and a text with a colon that is not a valid IP literal (no
 * DNS name contains one, so it can only be a mistyped IPv6 address or a
 * `host:port`). A name is only judged at send time, once it resolves, so the
 * sender resolver can drop these rows up front. Migration 344's backfill
 * mirrors this rule (and the ranges above) for legacy rows.
 */
export function isRefusedSmtpHost(host: string): boolean {
  if (isIP(host) !== 0) return isForbiddenSmtpAddress(host);
  return host.includes(":");
}

/**
 * يتحقق من منفذ وخادم SMTP الذي كتبته الشركة ويعيد كل عناوينه العامة بترتيب DNS للاتصال بها.
 *
 * Every resolved address must be public, not just the first: a name that
 * resolves to one public and one private address would otherwise let the
 * connector pick the private one. The caller connects only to the returned
 * literals (pinning), so a DNS answer that changes between check and connect
 * (rebinding) cannot redirect the socket; the whole list is returned so the
 * sender can fail over to a later record without resolving the name again.
 */
export async function resolveSafeSmtpAddresses(host: string, port: number): Promise<string[]> {
  if (!(ALLOWED_SMTP_PORTS as readonly number[]).includes(port)) {
    throw new Error(`${SMTP_HOST_FORBIDDEN}: port ${port} is not an SMTP port.`);
  }
  if (!isIP(host) && host.includes(":")) {
    throw new Error(`${SMTP_HOST_FORBIDDEN}: the SMTP host is not a valid address.`);
  }
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isForbiddenSmtpAddress)) {
    throw new Error(`${SMTP_HOST_FORBIDDEN}: the SMTP host points to a private address.`);
  }
  return addresses;
}
