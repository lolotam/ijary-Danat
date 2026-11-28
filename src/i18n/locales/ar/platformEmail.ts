/**
 * مفاتيح الترجمة العربية لصفحة بريد المنصة للمشرف العام.
 */
export const platformEmail: Record<string, string> = {
  "platform.nav.email": "البريد",
  "platformEmail.title": "بريد المنصة",
  "platformEmail.subtitle":
    "إعدادات مُرسِل البريد الافتراضي للمنصة (للقراءة فقط) وإرسال رسالة اختبار.",
  "platformEmail.configTitle": "إعدادات المُرسِل الحالية",
  "platformEmail.configDescription":
    "تُقرأ هذه القيم من متغيرات البيئة على الخادم ولا تُعرض أي أسرار كاملة.",
  "platformEmail.provider": "المزوّد",
  "platformEmail.provider.resend": "Resend",
  "platformEmail.provider.smtp": "SMTP",
  "platformEmail.provider.none": "غير مهيّأ",
  "platformEmail.from": "عنوان الإرسال",
  "platformEmail.apiKeyLast4": "مفتاح Resend API (آخر 4 محارف)",
  "platformEmail.smtpHost": "خادم SMTP",
  "platformEmail.smtpPort": "المنفذ",
  "platformEmail.smtpUser": "اسم المستخدم",
  "platformEmail.smtpPassLast4": "كلمة مرور SMTP (آخر 4 محارف)",
  "platformEmail.webhookConfigured": "توقيع Webhook مهيّأ",
  "platformEmail.webhookYes": "نعم",
  "platformEmail.webhookNo": "لا",
  "platformEmail.webhookPath": "رابط Webhook في Resend",
  "platformEmail.loadError": "تعذّر تحميل إعدادات بريد المنصة.",
  "platformEmail.testTitle": "إرسال بريد اختباري للمنصة",
  "platformEmail.testDescription":
    "يرسل رسالة اختبار متزامنة عبر مُرسِل المنصة فقط، ويُسجّل في سجل التدقيق (بحد 5 رسائل في الساعة).",
  "platformEmail.testRecipient": "البريد المستلم",
  "platformEmail.testSend": "إرسال بريد اختباري",
  "platformEmail.testSuccess": "تم إرسال بريد الاختبار بنجاح.",
  "platformEmail.testRateLimited":
    "تم تجاوز الحد الأقصى لرسائل الاختبار (5 في الساعة). حاول لاحقاً.",
  "platformEmail.testError": "فشل إرسال بريد الاختبار.",
};
