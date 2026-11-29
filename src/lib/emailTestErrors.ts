/*
 * رموز نتيجة إرسال بريد الاختبار (إعدادات الشركة ولوحة المنصة): مجموعة ثابتة صغيرة.
 *
 * Why fixed codes: provider error text can carry hosts, partial or encoded
 * credentials, or reachability hints, and pattern redaction cannot prove it
 * removed them all. The server returns only one of these codes; the browser
 * maps each to a translated message. Browser-safe on purpose (no server
 * imports), so both panels share it.
 */

/** كل رموز فشل بريد الاختبار التي قد يعيدها الخادم إلى المتصفح. */
export const EMAIL_TEST_ERROR_CODES = [
  "EMAIL_TEST_AUTH_FAILED",
  "EMAIL_TEST_SENDER_REJECTED",
  "EMAIL_TEST_RATE_LIMITED",
  "EMAIL_TEST_NOT_CONFIGURED",
  "EMAIL_TEST_HOST_FORBIDDEN",
  "EMAIL_TEST_CREDENTIAL_UNREADABLE",
  "EMAIL_TEST_RESERVATION_FAILED",
  "EMAIL_TEST_PROVIDER_ERROR",
] as const;

export type EmailTestErrorCode = (typeof EMAIL_TEST_ERROR_CODES)[number];

/** نتيجة إرسال بريد الاختبار كما تصل إلى المتصفح. */
export type EmailTestResult = { ok: true } | { ok: false; error: EmailTestErrorCode };

/** مراجعة إعدادات البريد كما يعيدها الخادم: الخيار وإصدارا صفّي المزوّدين. */
export interface EmailTestRevision {
  option: "platform" | "resend" | "smtp";
  resend: number | null;
  smtp: number | null;
}

/**
 * نتيجة بريد اختبار الشركة: عند النجاح تحمل المُرسِل ومراجعة الإعدادات اللذين استُعملا فعلاً.
 *
 * The server resolves the sender itself at send time, which can differ from
 * the preview the card shows (another admin's save, a rotated credential, a
 * switched provider), so the result names the sender and the settings
 * revision it actually used, and the card can say when that is not what it
 * shows. `revision` is null when a save landed while the sender was being
 * read, so the revision it used is not known.
 */
export type CompanyEmailTestResult =
  | { ok: true; from: string; replyTo: string | null; revision: EmailTestRevision | null }
  | { ok: false; error: EmailTestErrorCode };

/**
 * مفتاح نصّي لمراجعة إعدادات البريد، يتغيّر مع الخيار أو أي إصدار أسرار.
 */
export function emailRevisionKey(revision: EmailTestRevision): string {
  return `${revision.option}:${revision.resend ?? ""}:${revision.smtp ?? ""}`;
}

/** المُرسِل كما تعرضه البطاقة أو كما استعمله الاختبار: مراجعة الإعدادات والعنوانان. */
export interface EmailTestSender {
  /** null إن لم تُعرف المراجعة التي استُعملت. */
  revisionKey: string | null;
  from: string | null;
  replyTo: string | null;
}

/**
 * يستخرج العنوان من "الاسم <عنوان>" بحروف صغيرة؛ الاسم المعروض يتبع لغة الواجهة فلا يُقارن.
 *
 * The mailbox is the bracketed part at the very end: the quoted display name
 * is the company's own and may itself contain angle brackets.
 */
function addressOf(value: string | null): string {
  const trimmed = (value ?? "").trim();
  return (/<([^<>]+)>$/.exec(trimmed)?.[1] ?? trimmed).toLowerCase();
}

/**
 * هل أُرسل الاختبار بإعدادات غير المعروضة الآن، أو بإعدادات لا تُعرف؟
 *
 * The revision covers the option and both credentials; the From and Reply-To
 * addresses are compared as well, since Reply-To is the company email and
 * changes without a new revision. An unknown revision (an older server, or a
 * save that landed during the send) is never presented as a match.
 */
export function sentWithOtherSettings(sent: EmailTestSender, shown: EmailTestSender): boolean {
  return (
    sent.revisionKey === null ||
    sent.revisionKey !== shown.revisionKey ||
    addressOf(sent.from) !== addressOf(shown.from) ||
    addressOf(sent.replyTo) !== addressOf(shown.replyTo)
  );
}

/**
 * يعيد مفتاح الترجمة لرمز فشل بريد الاختبار، أو رسالة الفشل العامة لأي قيمة أخرى.
 *
 * Unknown values (an older server, a thrown transport error) fall back to the
 * generic message instead of showing raw text.
 */
export function emailTestErrorKey(code: unknown): string {
  return typeof code === "string" && (EMAIL_TEST_ERROR_CODES as readonly string[]).includes(code)
    ? `emailSender.testError.${code}`
    : "emailSender.test.failed";
}
