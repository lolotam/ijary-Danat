import { escapeHtml } from "@/lib/html";
import { BRAND, renderEmailDocument, type EmailLocale } from "@/lib/emailTemplates/layout";

/**
 * رسائل رمز استعادة كلمة المرور: بريد مُعلَّم بهوية الشركة، ونص واتساب قصير (spec B6).
 *
 * The code exists in plaintext only inside the strings these builders return:
 * the caller sends them directly and synchronously and never stores them, so
 * nothing here may be persisted, logged or audited.
 */

/** مدة صلاحية الرمز بالدقائق، كما تُذكر في الرسالة وكما يفرضها الخادم. */
export const RESET_CODE_TTL_MINUTES = 10;

/**
 * بداية نص واتساب لكل لغة؛ تسمح لمسارات استقبال صدى Evolution بالتعرّف على الرسالة وحجبها (D2).
 *
 * Every reset text starts with one of these prefixes, so the inbox ingestion
 * can recognise its own outbound echo without knowing the code.
 */
export const RESET_CODE_WHATSAPP_PREFIX: Record<EmailLocale, string> = {
  ar: "رمز إعادة تعيين كلمة المرور في",
  en: "Your password reset code for",
};

/** ما يُخزَّن بدل نص رسالة الرمز إن عادت صدىً إلى صندوق واتساب (D2). */
export const RESET_CODE_REDACTED_BODY = "[رمز أمان محجوب]";

/** مدخلات رسالة الرمز. */
export interface ResetCodeMessageInput {
  locale: EmailLocale;
  /** اسم الشركة المرسلة، أو اسم المنصة لمشرف المنصة. */
  senderName: string;
  code: string;
}

/**
 * يجعل اسم المُرسِل سطراً واحداً: كل فراغ أو سطر جديد متتالٍ يصير مسافة واحدة.
 *
 * A company name saved with a line break would otherwise split the WhatsApp
 * text across lines, and the echo check below would no longer see the
 * `name: code` slot on one line, so the code would be stored unredacted.
 */
export function singleLineSenderName(name: string): string {
  return name.replace(/\s+/gu, " ").trim();
}

/** أقصى طول لاسم المُرسِل في رسالة الرمز، وهو نفس حد خانة الاسم في فحص الصدى أدناه. */
export const SENDER_NAME_MAX_LENGTH = 200;

/** الاسم الثابت الذي يُستخدم حين يكون اسم المُرسِل فارغاً بعد التنظيف. */
export const SENDER_NAME_FALLBACK = "IJARY";

/**
 * يُرجع اسم المُرسِل سطراً واحداً بطول 1 إلى 200 حرف: يقصّ الطويل ويستبدل الفارغ بالاسم الثابت.
 *
 * The echo check matches the name slot with `.{1,200}`, so a longer name, or
 * an empty one, would build a text the check misses and the code would be
 * stored unredacted in the WhatsApp inbox. Length counts code points, the
 * same unit as the `u`-flag regex.
 */
export function boundedSenderName(name: string): string {
  const single = singleLineSenderName(name);
  const cut = Array.from(single).slice(0, SENDER_NAME_MAX_LENGTH).join("").trim();
  return cut || SENDER_NAME_FALLBACK;
}

/** بريد الرمز الجاهز للإرسال. */
export interface ResetCodeEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * يبني بريد رمز الاستعادة: الرمز كبيراً في الوسط، مدة الصلاحية، وتنبيه التجاهل.
 *
 * Built through `renderEmailDocument`, so the branded RTL shell, the logo
 * marker and the brand-name slot are the ones every other message uses; the
 * sender substitutes the company's logo and name on the way out.
 */
export function passwordResetCodeEmail(input: ResetCodeMessageInput): ResetCodeEmail {
  const { locale, code } = input;
  const senderName = boundedSenderName(input.senderName);
  const isAr = locale === "ar";
  const subject = isAr ? "رمز إعادة تعيين كلمة المرور" : "Your password reset code";
  const name = escapeHtml(senderName);
  const codeBlock = `<div dir="ltr" style="text-align:center;margin:24px 0;">
    <span style="display:inline-block;font-size:34px;font-weight:700;letter-spacing:10px;padding:14px 22px;border-radius:10px;background:${BRAND.bg};color:${BRAND.text};font-family:Consolas,Menlo,monospace;">${escapeHtml(code)}</span>
  </div>`;
  const body = isAr
    ? `<p>استخدم الرمز التالي لإعادة تعيين كلمة المرور لحسابك في ${name}:</p>
       ${codeBlock}
       <p>الرمز صالح لمدة ${RESET_CODE_TTL_MINUTES} دقائق، ولا تشاركه مع أحد.</p>
       <p style="color:${BRAND.muted};font-size:13px;">إذا لم تطلب إعادة تعيين كلمة المرور، تجاهل هذه الرسالة وستبقى كلمة مرورك كما هي.</p>`
    : `<p>Use this code to reset the password of your ${name} account:</p>
       ${codeBlock}
       <p>The code is valid for ${RESET_CODE_TTL_MINUTES} minutes. Do not share it with anyone.</p>
       <p style="color:${BRAND.muted};font-size:13px;">If you did not ask to reset your password, ignore this message and your password will stay as it is.</p>`;
  const text = isAr
    ? `رمز إعادة تعيين كلمة المرور في ${senderName}: ${code}. صالح لمدة ${RESET_CODE_TTL_MINUTES} دقائق. إذا لم تطلبه، تجاهل هذه الرسالة.`
    : `Your ${senderName} password reset code: ${code}. Valid for ${RESET_CODE_TTL_MINUTES} minutes. If you did not ask for it, ignore this message.`;
  return { subject, html: renderEmailDocument(locale, subject, body), text };
}

/**
 * يبني نص واتساب لرمز الاستعادة بالصيغة المعتمدة في المواصفة.
 */
export function passwordResetCodeWhatsApp(input: ResetCodeMessageInput): string {
  const { locale, code } = input;
  const senderName = boundedSenderName(input.senderName);
  return locale === "ar"
    ? `${RESET_CODE_WHATSAPP_PREFIX.ar} ${senderName}: ${code}. صالح لمدة ${RESET_CODE_TTL_MINUTES} دقائق. لا تشاركه مع أحد.`
    : `${RESET_CODE_WHATSAPP_PREFIX.en} ${senderName}: ${code}. Valid for ${RESET_CODE_TTL_MINUTES} minutes. Do not share it with anyone.`;
}

/**
 * ما يلي بادئة نص الرمز: اسم المُرسِل ثم نقطتان وستة أرقام بالضبط.
 *
 * The prefix alone would also catch a staff member typing "Your password
 * reset code for…" by hand; requiring the `: <6 digits>` slot that only the
 * builder above produces keeps ordinary chats untouched. The name slot is
 * bounded so a long chat that merely starts with the prefix is not matched.
 */
const RESET_CODE_AFTER_PREFIX = new RegExp(
  String.raw`^ .{1,${SENDER_NAME_MAX_LENGTH}}?: \d{6}(?!\d)`,
  "u",
);

/**
 * يخبر هل النص رسالة رمز استعادة، ليُحجب صداها قبل تخزينه في صندوق واتساب (D2).
 *
 * Whitespace is collapsed first, the same way the builders collapse the
 * sender name, so a name with a line break (or a provider that rewraps the
 * text) still reads as one `name: code` slot.
 */
export function isPasswordResetCodeText(text: string | null | undefined): boolean {
  const value = (text ?? "").replace(/\s+/gu, " ").trimStart();
  return Object.values(RESET_CODE_WHATSAPP_PREFIX).some(
    (prefix) =>
      value.startsWith(prefix) && RESET_CODE_AFTER_PREFIX.test(value.slice(prefix.length)),
  );
}

/**
 * يعيد نص رسالة واتساب كما يجب تخزينه: نص الحجب بدل رسالة رمز صادرة، والنص كما هو لغيرها.
 *
 * Only our own sends (`fromMe`) are redacted: an inbound message is the
 * other party's words and stays as written, even if it quotes the template.
 */
export function storedWhatsAppBody(body: string | null, fromMe: boolean): string | null {
  return fromMe && isPasswordResetCodeText(body) ? RESET_CODE_REDACTED_BODY : body;
}
