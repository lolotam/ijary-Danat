/**
 * مفاتيح الترجمة (ar) لاستعادة كلمة المرور برمز من 6 أرقام.
 *
 * The wording never confirms that an account exists: the same sentences are
 * shown for a real account, an unknown one and a failed delivery (spec B4).
 */
export const forgotPassword: Record<string, string> = {
  "forgotPassword.link": "نسيت كلمة المرور؟",
  "forgotPassword.title": "استعادة كلمة المرور",
  "forgotPassword.identify.description":
    "اكتب اسم المستخدم أو البريد الإلكتروني أو رقم الجوال المرتبط بحسابك.",
  "forgotPassword.identify.descriptionEmail": "اكتب البريد الإلكتروني لحساب مشرف المنصة.",
  "forgotPassword.identify.identifier": "اسم المستخدم أو البريد الإلكتروني أو رقم الجوال",
  "forgotPassword.identify.email": "البريد الإلكتروني",
  "forgotPassword.identify.submit": "متابعة",
  "forgotPassword.channel.description": "اختر الوسيلة التي نرسل إليها رمز التحقق.",
  "forgotPassword.channel.email": "البريد الإلكتروني",
  "forgotPassword.channel.whatsapp": "واتساب",
  "forgotPassword.channel.registered.email": "البريد المسجّل",
  "forgotPassword.channel.registered.whatsapp": "واتساب المسجّل",
  "forgotPassword.channel.submit": "إرسال الرمز",
  "forgotPassword.channel.none": "لا توجد وسيلة متاحة لإرسال رمز التحقق. تواصل مع مسؤول الحساب.",
  "forgotPassword.verify.description":
    "إذا كانت الوجهة مرتبطة بحساب، فسيصلك رمز من 6 أرقام صالح لمدة 10 دقائق.",
  "forgotPassword.verify.code": "رمز التحقق",
  "forgotPassword.verify.submit": "تعيين كلمة المرور",
  "forgotPassword.verify.resend": "إعادة إرسال الرمز",
  "forgotPassword.verify.resent": "أُعيد إرسال الرمز.",
  "forgotPassword.verify.codeFormat": "الرمز مكوّن من 6 أرقام.",
  "forgotPassword.done": "تم تغيير كلمة المرور. سجّل الدخول بكلمة المرور الجديدة.",
  "forgotPassword.signIn": "العودة إلى تسجيل الدخول",
  "forgotPassword.startOver": "طلب رمز جديد",
  "forgotPassword.error.rateLimited": "حاول مرة أخرى لاحقاً.",
  "forgotPassword.error.requestInvalid": "انتهت صلاحية الطلب. ابدأ من جديد.",
  "forgotPassword.error.codeInvalid": "الرمز غير صحيح أو منتهي.",
  "forgotPassword.error.held": "جارٍ التحقق من طلب سابق لهذا الحساب. حاول مرة أخرى بعد بضع دقائق.",
  "forgotPassword.error.passwordRejected": "رُفضت كلمة المرور هذه. اختر كلمة مرور أخرى.",
  "forgotPassword.error.failed": "تعذّر إكمال العملية. حاول مرة أخرى.",
};
