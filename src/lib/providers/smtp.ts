import type { EmailProviderMessage, ProviderResult } from "@/lib/providers/types";
import {
  configPortValue,
  configValue,
  DELIVERY_INDETERMINATE,
  parseSmtpPort,
  PROVIDER_TIMEOUT_MS,
  ProviderDeliveryError,
  providerSecret,
  verbatimDecryptedSecret,
  providerSetting,
  readProviderEnv,
} from "@/lib/providers/types";
import { resolveSafeSmtpAddresses } from "@/lib/providers/smtpHostGuard.server";
import { stripMarkup } from "@/lib/templateRender";

/**
 * يبني Message-ID ثابتاً من مفتاح منع التكرار، على نطاق المُرسِل.
 *
 * SMTP has no idempotency key. A stable Message-ID is the closest thing: a
 * retry after a timeout carries the same id, and Gmail and most mail stores
 * collapse a second copy with an id they have already filed. Returns undefined
 * (nodemailer then generates one) when there is no key or no sender domain.
 */
function stableMessageId(from: string, idempotencyKey?: string): string | undefined {
  const domain = /@([^\s>]+)>?\s*$/.exec(from)?.[1];
  return idempotencyKey && domain ? `<${idempotencyKey}@${domain}>` : undefined;
}

/**
 * رموز أخطاء Node التي تعني أن اتصال TCP لم يُفتح أصلاً، فلا رسالة سُلّمت.
 *
 * Each is raised only while the socket is being set up: no local address or
 * port to bind (EADDRNOTAVAIL, EADDRINUSE), a refusal or no route
 * (ECONNREFUSED, EHOSTUNREACH, ENETUNREACH), or a name that did not resolve
 * (ENOTFOUND, EAI_AGAIN). ECONNRESET is absent on purpose.
 */
const NEVER_CONNECTED_CODES =
  /\b(EADDRNOTAVAIL|EADDRINUSE|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN)\b/;

/**
 * استدعاءات النظام التي تسبق فتح المقبس: الاتصال نفسه، وحلّ الاسم قبله.
 *
 * Node stamps `syscall` on the error of the call that failed. `connect` is set
 * only by a connect() that never completed and `getaddrinfo` only by the
 * lookup before it; an error on an open socket says `read` or `write`.
 */
const SOCKET_SETUP_SYSCALLS: ReadonlySet<string> = new Set(["connect", "getaddrinfo"]);

/**
 * هل فشل الاتصال قبل تحية الخادم، فيصحّ تجربة العنوان التالي دون خطر إرسال مكرّر؟
 *
 * Checked against nodemailer 9.1.1 `lib/smtp-connection/index.js`:
 * - `command: "CONN"` proves nothing, and nodemailer has no other
 *   connect-phase marker. The connect-phase handler
 *   (`_onConnectionSocketError`, line 233, via `_onConnectionError`, line 434)
 *   and the open-socket one `_onConnect` swaps in (`_onSocketError`, line 225)
 *   both report `ESOCKET` / `CONN`, so a reset after DATA looks the same.
 * - `_formatError` (line 932) keeps the Node error object and overwrites only
 *   its `code` with `ESOCKET`. What survives is Node's own `syscall` and its
 *   message ("connect EADDRNOTAVAIL 1.2.3.4:587 - Local (0.0.0.0:0)"): a
 *   setup syscall (`SOCKET_SETUP_SYSCALLS`) with one of
 *   `NEVER_CONNECTED_CODES` in that text is only raised by a socket that never
 *   opened, so no byte of the message left this process.
 * - The two connect-phase timers raise `ETIMEDOUT` with the exact texts
 *   "Connection timeout" (`_setupConnectionHandlers`) and "Greeting never
 *   received" (`_onConnect`, only while the greeting is still awaited). The
 *   idle socket timer says "Timeout" and can fire mid-transaction.
 * ECONNRESET, and anything else, may follow an accepted DATA, so it is never
 * retried on another address.
 */
export function isPreGreetingConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  if (code === "ETIMEDOUT")
    return /^(connection timeout|greeting never received)$/i.test(error.message);
  return (
    typeof syscall === "string" &&
    SOCKET_SETUP_SYSCALLS.has(syscall) &&
    NEVER_CONNECTED_CODES.test(`${String(code)} ${error.message}`)
  );
}

/**
 * رموز nodemailer التي تعني أن الإرسال رُفض قبل أن تكتمل الرسالة، فلا رسالة سُلّمت.
 *
 * Each is raised either before DATA (authentication, the envelope, STARTTLS,
 * DNS, REQUIRETLS) or as the server's own refusal of the message (`EMESSAGE`
 * carries the reply to the final dot). `ESOCKET`, `ECONNECTION`, `EPROTOCOL`,
 * `ESTREAM` and the idle `ETIMEDOUT` are absent: they can follow an accepted
 * DATA whose reply never reached us.
 */
const REFUSED_BEFORE_DELIVERY_CODES: ReadonlySet<string> = new Set([
  "EAUTH",
  "EENVELOPE",
  "EMESSAGE",
  "ETLS",
  "EDNS",
  "EREQUIRETLS",
]);

/**
 * هل يثبت خطأ SMTP أن الرسالة لم تُسلَّم، فيصحّ أن يعيد طابور الإشعارات إرسالها؟
 *
 * Proven undelivered: the connection never opened or never got a greeting,
 * the server answered with a reply code (`responseCode`, set by nodemailer's
 * `_formatError` from the server's line), or one of the refusal codes above.
 * Everything else (a reset, an unexpected close, the idle timeout, an error
 * nodemailer did not classify) happened on an open connection and may follow
 * an accepted message, so the caller reports it as indeterminate.
 */
function provesNotDelivered(error: unknown): boolean {
  if (isPreGreetingConnectionError(error)) return true;
  if (!(error instanceof Error)) return false;
  const { code, responseCode } = error as { code?: unknown; responseCode?: unknown };
  if (typeof responseCode === "number" && responseCode > 0) return true;
  return typeof code === "string" && REFUSED_BEFORE_DELIVERY_CODES.has(code);
}

/**
 * المهلة الكلية لكل محاولات الاتصال بعناوين الخادم الواحد، مشتركةً بينها.
 *
 * Each address used to get its own fresh connection and greeting timeout, so a
 * host with five dead addresses held a test request for about 100 s. Every
 * attempt now gets a share of what is left of this budget (`attemptAllowanceMs`).
 */
export const SMTP_FAILOVER_BUDGET_MS = PROVIDER_TIMEOUT_MS;

/** أقل وقت متبقٍّ يستحق فتح اتصال جديد؛ تحته يُعاد الخطأ الأخير بدل محاولة محكوم عليها. */
const MIN_ATTEMPT_MS = 1_000;

/**
 * يحسب نصيب محاولة الاتصال الحالية من المهلة المتبقية.
 *
 * A non-final attempt gets an equal share of what is left across the
 * addresses still to try, never less than `MIN_ATTEMPT_MS`, so one address
 * that silently drops packets cannot spend the time a healthy later address
 * needs. The final attempt gets everything left. Never below `MIN_ATTEMPT_MS`
 * either: a zero timer is read by nodemailer as "use the 2-minute default".
 */
function attemptAllowanceMs(remainingMs: number, addressesLeft: number): number {
  const remaining = Math.max(remainingMs, MIN_ATTEMPT_MS);
  if (addressesLeft <= 1) return remaining;
  return Math.min(remaining, Math.max(Math.floor(remaining / addressesLeft), MIN_ATTEMPT_MS));
}

/**
 * يقسم نصيب المحاولة بين مؤقّت الاتصال ومؤقّت التحية بحيث لا يتجاوز مجموعهما النصيب.
 *
 * nodemailer starts the greeting timer only once the socket connects, so the
 * two run one after the other: each given the whole allowance, a host that
 * connects just before its timer fires and then never greets held the request
 * for nearly twice the budget. Half each keeps the sum within the allowance;
 * both are also capped at `PROVIDER_TIMEOUT_MS`, the per-phase limit.
 */
function connectTimers(allowanceMs: number): {
  connectionTimeout: number;
  greetingTimeout: number;
} {
  const connectionTimeout = Math.min(PROVIDER_TIMEOUT_MS, Math.floor(allowanceMs / 2));
  const greetingTimeout = Math.min(PROVIDER_TIMEOUT_MS, allowanceMs - connectionTimeout);
  return { connectionTimeout, greetingTimeout };
}

/** ما يلزم لفتح اتصال SMTP واحد إلى عنوان محدّد. */
interface SmtpTarget {
  connectHost: string;
  host: string;
  port: number;
  companyTypedHost: boolean;
  user?: string;
  pass?: string;
  /** أقصى مدة للاتصال والتحية معاً في هذه المحاولة (نصيبها من المهلة الكلية). */
  connectBudgetMs: number;
}

/**
 * يرسل الرسالة عبر اتصال واحد إلى عنوان محدّد ويعيد معرّفها.
 *
 * A failure that does not prove the message undelivered becomes a
 * `ProviderDeliveryError` with `DELIVERY_INDETERMINATE`: the dispatch then
 * skips the fallback provider and the notification drain parks the row in
 * `needs_review` instead of sending it again. A proven pre-greeting failure
 * stays raw so the caller can still try the next vetted address.
 */
async function sendOnce(
  nodemailer: Pick<typeof import("nodemailer"), "createTransport">,
  target: SmtpTarget,
  message: EmailProviderMessage,
): Promise<ProviderResult> {
  const { connectHost, host, port, companyTypedHost, user, pass, connectBudgetMs } = target;
  const transporter = nodemailer.createTransport({
    host: connectHost,
    port,
    secure: port === 465,
    // A company server must upgrade with STARTTLS on the other ports: without
    // it nodemailer would send the password and the mail (reset codes
    // included) in plaintext to a server that does not offer TLS.
    ...(companyTypedHost ? { tls: { servername: host }, requireTLS: port !== 465 } : {}),
    auth: user && pass ? { user, pass } : undefined,
    // nodemailer's defaults are 2 minutes to connect and 10 minutes of socket
    // silence, long enough to stall the whole notification drain (audit H13).
    // The socket limit is idle time, not total time, so a large PDF upload
    // that keeps sending bytes is not cut off by it.
    ...connectTimers(connectBudgetMs),
    socketTimeout: PROVIDER_TIMEOUT_MS * 3,
  });

  const info = await transporter
    .sendMail({
      from: message.from,
      to: message.to.join(", "),
      subject: message.subject,
      messageId: stableMessageId(message.from, message.idempotencyKey),
      html: message.body,
      // stripMarkup, not a bare tag regex: it exists because that crude version
      // already shipped broken plain-text to tenants — no line breaks, raw
      // `&amp;` entities (audit M33).
      text: stripMarkup(message.body),
      // The reply address is the company's own, so an answer reaches the office
      // rather than the no-reply address the message was sent from.
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      attachments: message.attachments?.map((attachment) => ({
        filename: attachment.filename,
        content: attachment.content,
        contentType: attachment.contentType,
      })),
    })
    .catch((error: unknown) => {
      if (provesNotDelivered(error)) throw error;
      throw new ProviderDeliveryError(
        "The SMTP connection failed mid-send; the message may have been delivered.",
        DELIVERY_INDETERMINATE,
      );
    });

  return { messageId: info.messageId || `smtp-${Date.now()}` };
}

/**
 * يرسل رسالة بريد عبر خادم SMTP ويعيد معرّف الرسالة.
 *
 * The host, the port and the user come from the provider config — either
 * written directly by the company that owns the sender or read through the
 * environment reference the platform's own rows were seeded with. The password
 * comes from the encrypted company secret when there is one, and from the
 * environment otherwise. A company-typed host is tried on each distinct vetted
 * address in DNS order, moving on only when the connection provably never
 * opened or never got a greeting, and only while the shared budget lasts.
 */
export async function sendWithSmtp(message: EmailProviderMessage): Promise<ProviderResult> {
  const nodemailer = (await import("nodemailer")).default;
  const host = providerSetting(message.config, "host");
  if (!host) throw new Error("SMTP host is not configured.");
  // The platform's SMTP password may only go to the platform's SMTP host: a
  // company that types its own host must store its own password as well. The
  // verbatim reader is the one authentication uses, so both agree on what a
  // stored password is (a whitespace-only value counts as none).
  const companySecret = verbatimDecryptedSecret(message.config);
  if (!companySecret && configValue(message.config, "host")) {
    throw new Error("A platform credential can only be sent to the platform's own endpoint.");
  }
  // The port may be written directly or named through `port_env`, and both are
  // read by `parseSmtpPort`, the rule the resolver and migration 344 share. An
  // unset variable or an unreadable port fails the send loudly, the safer
  // reading than quietly defaulting to 587.
  const portValue = configPortValue(message.config);
  const portEnvName = configValue(message.config, "port_env");
  const port = portValue
    ? parseSmtpPort(portValue)
    : portEnvName
      ? parseSmtpPort(readProviderEnv(portEnvName))
      : 587;
  if (port === null) throw new Error("SMTP port is invalid.");
  const user = providerSetting(message.config, "user") ?? undefined;
  const pass = companySecret ?? providerSecret(message.config) ?? undefined;
  // A host the company typed is vetted and the socket pinned to the vetted
  // addresses (SSRF); TLS still checks the certificate against the typed name.
  const companyTypedHost = Boolean(configValue(message.config, "host"));
  const connectHosts = companyTypedHost
    ? [...new Set(await resolveSafeSmtpAddresses(host, port))]
    : [host];

  const deadline = Date.now() + SMTP_FAILOVER_BUDGET_MS;
  for (const [index, connectHost] of connectHosts.entries()) {
    try {
      return await sendOnce(
        nodemailer,
        {
          connectHost,
          host,
          port,
          companyTypedHost,
          user,
          pass,
          connectBudgetMs: attemptAllowanceMs(deadline - Date.now(), connectHosts.length - index),
        },
        message,
      );
    } catch (error) {
      const isLast = index === connectHosts.length - 1;
      const budgetSpent = deadline - Date.now() < MIN_ATTEMPT_MS;
      if (isLast || budgetSpent || !isPreGreetingConnectionError(error)) throw error;
    }
  }
  throw new Error("SMTP host is not configured.");
}
