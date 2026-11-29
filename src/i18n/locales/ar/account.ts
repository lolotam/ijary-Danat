/**
 * ترجمة صفحة «حسابي» وقائمة الحساب في الترويسة وخطوة التحقق بخطوتين (العربية).
 *
 * The `mfa.*` keys are shared by every panel's second-factor step — the super
 * admin's mandatory one and the optional one of staff and renters — so the
 * code is asked for in the same words everywhere.
 */
export const account: Record<string, string> = {
  "mfa.title": "التحقق بخطوتين",
  "mfa.subtitle": "أدخل رمز تطبيق المصادقة لإكمال الدخول.",
  "mfa.enrollHint": "افتح تطبيق المصادقة وامسح رمز QR أو أضف المفتاح يدوياً، ثم أدخل الرمز.",
  "mfa.scan": "رمز QR للإعداد",
  "mfa.secret": "مفتاح الإعداد",
  "mfa.verifiedHint": "أدخل الرمز الحالي من تطبيق المصادقة.",
  "mfa.code": "رمز التحقق",
  "mfa.submit": "تأكيد الرمز",
  "mfa.submitting": "جارٍ التحقق…",
  "mfa.error.code": "أدخل رمزاً مكوّناً من ستة أرقام.",
  "mfa.error.generic": "تعذّر التحقق. تأكد من الرمز وحاول مرة أخرى.",
  "mfa.signOut": "تسجيل الخروج",
  "mfa.recovery.useLink": "لا أملك رمز التطبيق؟ استخدم رمز استعادة",
  "mfa.recovery.back": "العودة إلى رمز التطبيق",
  "mfa.recovery.hint": "أدخل رمز الاستعادة المكوّن من ثماني خانات، مع الشرطة أو بدونها.",
  "mfa.recovery.code": "رمز الاستعادة",
  "mfa.recovery.submit": "تأكيد رمز الاستعادة",
  "mfa.recovery.error.code": "أدخل رمز استعادة صحيحاً من ثماني خانات.",
  "mfa.recovery.error.invalid": "رمز الاستعادة غير صالح أو مستخدم من قبل.",
  "mfa.recovery.error.rateLimited": "محاولات كثيرة. حاول مرة أخرى بعد ساعة.",
  "mfa.recovery.removed": "تمت إزالة التحقق بخطوتين. أعد إعداده من حسابك.",
  "mfa.recovery.refreshFailed":
    "تم استبدال الرمز، لكن تعذّر تحديث الجلسة. أعد تحميل الصفحة والمحاولة مرة أخرى.",
  "mfa.recovery.generateFailed":
    "تعذّر إنشاء رموز الاستعادة. يمكنك المتابعة وإنشائها لاحقاً من حسابك.",
  "mfa.recovery.continue": "متابعة",

  "account.menu.open": "قائمة الحساب",
  "account.menu.settings": "حسابي / الإعدادات",
  "account.menu.signOut": "تسجيل الخروج",
  "account.role.superAdmin": "مشرف المنصة",
  "account.role.staff": "موظف",

  "account.title": "حسابي",
  "account.subtitle": "بيانات حسابك وإعدادات الدخول.",
  "account.profile.title": "بيانات الحساب",
  "account.password.title": "كلمة المرور",
  "account.password.hint": "غيّر كلمة المرور الحالية. سيُطلب منك الدخول من جديد بعد التغيير.",
  "account.password.change": "تغيير كلمة المرور",

  "account.platformPassword.current": "كلمة المرور الحالية",
  "account.platformPassword.new": "كلمة المرور الجديدة",
  "account.platformPassword.confirm": "تأكيد كلمة المرور الجديدة",
  "account.platformPassword.submit": "تغيير كلمة المرور",
  "account.platformPassword.submitting": "جارٍ التغيير…",
  "account.platformPassword.changed": "تم تغيير كلمة المرور. سجّل الدخول مرة أخرى.",
  "account.platformPassword.sessionsNotRevoked": "قد تبقى جلساتك الأخرى مسجّلة الدخول لفترة.",
  "account.platformPassword.error.currentRequired": "أدخل كلمة المرور الحالية.",
  "account.platformPassword.error.weak": "يجب أن تكون كلمة المرور الجديدة 8 أحرف على الأقل.",
  "account.platformPassword.error.sameAsCurrent": "يجب أن تختلف كلمة المرور الجديدة عن الحالية.",
  "account.platformPassword.error.mismatch": "كلمتا المرور غير متطابقتين.",
  "account.platformPassword.error.wrongPassword": "كلمة المرور الحالية غير صحيحة.",
  "account.platformPassword.error.rateLimited": "محاولات كثيرة. حاول مرة أخرى لاحقاً.",
  "account.platformPassword.error.busy":
    "يجري تغيير آخر لكلمة المرور هذه الآن. حاول مرة أخرى بعد دقائق.",
  "account.platformPassword.error.generic": "تعذّر تغيير كلمة المرور. حاول مرة أخرى.",

  "account.2fa.title": "التحقق بخطوتين",
  "account.2fa.statusOn": "مفعّل",
  "account.2fa.statusOff": "غير مفعّل",
  "account.2fa.offHint":
    "عند التفعيل يُطلب رمز من تطبيق المصادقة على هاتفك بعد كلمة المرور في كل دخول.",
  "account.2fa.enable": "تفعيل التحقق بخطوتين",
  "account.2fa.confirmEnable": "تأكيد وتفعيل",
  "account.2fa.enabled": "تم تفعيل التحقق بخطوتين.",
  "account.2fa.disable": "إيقاف التحقق بخطوتين",
  "account.2fa.disableHint": "أدخل رمزاً جديداً من تطبيق المصادقة لتأكيد الإيقاف.",
  "account.2fa.confirmDisable": "تأكيد الإيقاف",
  "account.2fa.disabled": "تم إيقاف التحقق بخطوتين.",
  "account.2fa.mandatory": "التحقق بخطوتين إلزامي لحسابات مشرفي المنصة ولا يمكن إيقافه.",
  "account.2fa.factorFallback": "تطبيق المصادقة",
  "account.2fa.addedOn": "أُضيف في",
  "account.2fa.retry": "إعادة المحاولة",
  "account.2fa.supportSession":
    "لا يمكن تغيير التحقق بخطوتين أثناء جلسة دعم. يغيّره صاحب الحساب من حسابه.",
  "account.2fa.regenerate": "إنشاء رموز استعادة جديدة",
  "account.2fa.regenerateConfirm": "ستتوقف رموز الاستعادة القديمة عن العمل. هل تريد المتابعة؟",
  "account.2fa.recoveryFailed": "تعذّر إنشاء رموز الاستعادة. حاول مرة أخرى.",

  "account.recoveryCodes.title": "رموز الاستعادة",
  "account.recoveryCodes.warning":
    "تُعرض هذه الرموز مرة واحدة فقط. انسخها أو نزّلها واحتفظ بها في مكان آمن، ولن تظهر مجدداً.",
  "account.recoveryCodes.copy": "نسخ الكل",
  "account.recoveryCodes.copied": "تم النسخ",
  "account.recoveryCodes.copyFailed": "تعذّر النسخ. نزّل الملف بدلاً من ذلك.",
  "account.recoveryCodes.download": "تنزيل ملف نصوص",
  "account.recoveryCodes.saved": "حفظت الرموز",
};
