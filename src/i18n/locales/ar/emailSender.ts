/**
 * مفاتيح الترجمة العربية لإعدادات ومُرسِل البريد للشركة (قصة المستخدم 10 + الترحيل 344).
 */
export const emailSender: Record<string, string> = {
  "emailSender.title": "مُرسِل البريد",
  "emailSender.subtitle":
    "اختر طريقة إرسال البريد الإلكتروني للشركة وأجرِ اختباراً للتحقق من الإعداد.",
  "emailSender.mode": "المُرسِل",
  "emailSender.own": "مُرسِل الشركة",
  "emailSender.platform": "المُرسِل الافتراضي للمنصة",
  "emailSender.none": "لا يوجد مُرسِل مُهيّأ",
  "emailSender.from": "عنوان الإرسال",
  "emailSender.replyTo": "الردود تصل إلى",
  "emailSender.hint":
    "الشركة التي لا تُهيّئ مُرسّلاً خاصاً ترسل من مُرسّل المنصة، ويظهر اسمها في الرسالة ويصل الرد إلى عنوانها.",
  "emailSender.loadError": "تعذّر قراءة حالة مُرسِل البريد.",
  "emailSender.configuredBadge": "جاهز للإرسال",
  "emailSender.notConfiguredBadge": "غير مهيّأ",
  "emailSender.option.platform": "بريد إيجاري (المنصة)",
  "emailSender.option.platformDesc":
    "يُرسل عبر خادم المنصة باسم الشركة، وتصل الردود إلى بريد الشركة.",
  "emailSender.option.platformUnavailable":
    "غير متاح حالياً — لم يتم تهيئة مُرسِل المنصة على الخادم.",
  "emailSender.option.resend": "حساب Resend خاص",
  "emailSender.option.resendDesc": "الإرسال عبر حساب Resend الخاص بالشركة مع تتبّع الارتداد.",
  "emailSender.option.smtp": "خادم SMTP خاص",
  "emailSender.option.smtpDesc": "الإرسال عبر خادم SMTP الخاص بالشركة.",
  "emailSender.field.fromEmail": "عنوان المُرسِل (From)",
  "emailSender.field.apiKey": "مفتاح Resend API",
  "emailSender.field.webhookSecret": "سرّ توقيع Webhook",
  "emailSender.field.host": "خادم SMTP",
  "emailSender.field.port": "المنفذ",
  "emailSender.field.user": "اسم المستخدم",
  "emailSender.field.password": "كلمة المرور",
  "emailSender.secretKeepHint": "اتركه فارغاً للاحتفاظ بالسرّ المحفوظ.",
  "emailSender.webhookUrl": "رابط Webhook للتسجيل في Resend",
  "emailSender.copyWebhook": "نسخ الرابط",
  "emailSender.copiedWebhook": "تم نسخ رابط الـ Webhook.",
  "emailSender.saveButton": "حفظ إعدادات البريد",
  "emailSender.saved": "تم حفظ إعدادات البريد.",
  "emailSender.savePermissionHint":
    "يتطلب حفظ إعدادات البريد صلاحية إدارة المستخدمين بالإضافة إلى صلاحية التكاملات.",
  "emailSender.error.secretRequired": "يرجى إدخال جميع الأسرار المطلوبة عند الإعداد لأول مرة.",
  "emailSender.error.settingsConflict":
    "تغيّرت إعدادات البريد بعد فتح الصفحة (ربما حفظها مشرف آخر). أعد تحميل الإعدادات ثم أدخل تعديلاتك من جديد.",
  "emailSender.reloadSettings": "إعادة تحميل الإعدادات",
  "emailSender.reloadError": "تعذّرت إعادة تحميل إعدادات البريد. حاول مرة أخرى.",
  "emailSender.refreshWarning":
    "تعذّر تحديث إعدادات البريد؛ المعروض هو آخر نسخة محمّلة وقد لا يكون الأحدث.",
  "emailSender.error.rateLimited":
    "تم تجاوز الحد الأقصى لرسائل الاختبار (5 رسائل في الساعة). حاول لاحقاً.",
  "emailSender.error.invalidEmail": "يرجى إدخال بريد إلكتروني صحيح.",
  "emailSender.error.requiredField": "هذا الحقل مطلوب.",
  "emailSender.error.invalidPort": "المنافذ المسموح بها لـ SMTP هي 25 أو 465 أو 587 أو 2525.",
  "emailSender.error.hostForbidden":
    "خادم SMTP يشير إلى عنوان داخلي أو غير مسموح. استخدم خادماً عاماً.",
  "emailSender.error.authFailed": "رفض خادم البريد اسم المستخدم أو كلمة المرور.",
  "emailSender.test.title": "إرسال بريد اختباري",
  "emailSender.test.recipient": "البريد المستلم",
  "emailSender.test.recipientPlaceholder": "name@example.com",
  "emailSender.test.send": "إرسال اختبار",
  "emailSender.test.sending": "جارٍ الإرسال...",
  "emailSender.test.success": "تم إرسال رسالة الاختبار بنجاح.",
  "emailSender.test.otherSettings": "أُرسلت هذه الرسالة بإعدادات تختلف عن المعروضة الآن.",
  "emailSender.test.failed": "تعذّر إرسال رسالة الاختبار.",
  "emailSender.testError.EMAIL_TEST_AUTH_FAILED":
    "رفض المزوّد بيانات الدخول. راجع مفتاح API أو اسم مستخدم وكلمة مرور SMTP.",
  "emailSender.testError.EMAIL_TEST_SENDER_REJECTED":
    "رفض المزوّد المُرسِل. تحقّق من نطاق الإرسال أو عنوان المُرسِل.",
  "emailSender.testError.EMAIL_TEST_RATE_LIMITED":
    "رسائل اختبار كثيرة. المسموح 5 رسائل في الساعة؛ حاول لاحقاً.",
  "emailSender.testError.EMAIL_TEST_NOT_CONFIGURED":
    "خيار البريد المختار غير مكتمل الإعداد. احفظ إعداداته أولاً.",
  "emailSender.testError.EMAIL_TEST_HOST_FORBIDDEN":
    "خادم SMTP يشير إلى عنوان داخلي أو غير مسموح. استخدم خادماً عاماً.",
  "emailSender.testError.EMAIL_TEST_CREDENTIAL_UNREADABLE":
    "تعذّرت قراءة بيانات الدخول المحفوظة. أدخلها مرة أخرى واحفظ.",
  "emailSender.testError.EMAIL_TEST_RESERVATION_FAILED":
    "تعذّر بدء الاختبار. حاول مرة أخرى بعد قليل.",
  "emailSender.testError.EMAIL_TEST_PROVIDER_ERROR":
    "رفض مزوّد البريد الرسالة. راجع الإعدادات وحاول مرة أخرى.",
  "emailSender.logo.save": "حفظ الشعار",
  "emailSender.logo.saved": "تم حفظ شعار البريد.",
  "emailSender.logo.saveError": "تعذّر حفظ شعار البريد.",
};
