/**
 * ترجمة رسائل رفض عمليات لوحة المنصة (العربية).
 *
 * The panel turns a refusal code into one of these messages, so the server
 * carries the code alone and this file carries the sentence — one wording per
 * reason, in the language the super admin reads.
 */
export const platformCompanies: Record<string, string> = {
  "platformCompanies.error.SLUG_INVALID":
    "المعرّف المختصر غير صالح: اكتبه بحروف صغيرة وأرقام وشرطات، من 3 إلى 32 محرفاً، بلا شرطة في أوله ولا آخره.",
  "platformCompanies.error.SLUG_RESERVED": "هذا المعرّف المختصر محجوز للمنصة، اختر اسماً آخر.",
  "platformCompanies.error.SLUG_TAKEN": "هذا المعرّف المختصر مستخدم من شركة أخرى، اختر اسماً آخر.",
  "platformCompanies.error.SLUG_IMMUTABLE": "لا يمكن تغيير المعرّف المختصر بعد إنشاء الشركة.",
  "platformCompanies.error.PLATFORM_ADMIN_REQUIRED": "هذه العملية تتطلب حساب مشرف منصة.",
  "platformCompanies.error.COMPANY_NOT_FOUND": "هذه الشركة غير موجودة.",
  "platformCompanies.error.USER_NOT_FOUND": "هذا الحساب غير موجود في هذه الشركة.",
  "platformCompanies.error.PASSWORD_WRITE_BUSY":
    "يجري الآن تغيير أو استعادة لكلمة مرور هذا الحساب. حاول مرة أخرى بعد دقائق.",
  "platformCompanies.error.USERNAME_TAKEN": "اسم المستخدم محجوز لحساب آخر داخل الشركة نفسها.",
  "platformCompanies.error.EMAIL_TAKEN": "البريد الإلكتروني محجوز لحساب آخر داخل الشركة نفسها.",
  "platformCompanies.error.COMPANY_NOT_SUSPENDED": "أوقف الشركة أو أرشفها قبل حذفها نهائياً.",
  "platformCompanies.error.COMPANY_NOT_EMPTY":
    "لا يمكن حذف الشركة: فيها عقود أو فواتير أو مدفوعات أو طلبات دفع أو مصروفات أو رواتب أو مستندات أو رسائل مستأجرين. أرشفها بدلاً من ذلك.",
  "platformCompanies.error.CONFIRM_NAME_MISMATCH": "الاسم المكتوب لا يطابق اسم الشركة.",
  "platformCompanies.error.COMPANY_UPDATE_CONFLICT":
    "تغيّرت بيانات الشركة منذ فتح الصفحة، فلم يُحفظ هذا التعديل. أُعيد تحميل الشركة: راجع القيم ثم احفظ مرة أخرى.",
  "platformCompanies.error.COMPANY_STORAGE_CLEANUP_FAILED":
    "تعذّر حذف بعض الملفات العامة للشركة، وقد تكون ملفات عامة أخرى حُذفت بالفعل. الشركة لم تُحذف وحذفها ما زال جارياً: أعد المحاولة أو ألغِ الحذف. إذا لم يتأكد حذف ملفات سابق، فقد تظل إعادة المحاولة والإلغاء غير متاحين لمدة تصل إلى 24 ساعة.",
  "platformCompanies.error.COMPANY_DELETION_IN_PROGRESS":
    "بدأ حذف هذه الشركة ولم يكتمل. أعد محاولة الحذف أو ألغه قبل أي تغيير آخر.",
  "platformCompanies.error.COMPANY_DELETION_NOT_STARTED":
    "لم يبدأ حذف هذه الشركة بعد. ابدأ الحذف من جديد.",
  "platformCompanies.error.COMPANY_DELETION_BUSY":
    "محاولة حذف هذه الشركة ما زالت مفتوحة وقد تكون ما زالت تحذف ملفاتها، فلا يمكن إلغاء الحذف أو إعادة محاولته الآن. حاول مرة أخرى بعد انتهاء المحاولة، أو بعد 24 ساعة إذا لم تنتهِ.",
  "platformCompanies.error.COMPANY_DELETION_ATTEMPT_EXPIRED":
    "توقف الحذف لأن المحاولة استغرقت وقتاً أطول من المسموح، والشركة لم تُحذف. قد لا تتمكن من إعادة المحاولة أو إلغاء الحذف حتى تنتهي المحاولة السابقة (حتى 24 ساعة).",
  "platformCompanies.error.ARCHIVE_REASON_INVALID": "اكتب سبباً للأرشفة لا يزيد على 500 محرف.",
  "platformCompanies.error.PLATFORM_ACTOR_REQUIRED": "هذه العملية تتطلب حساب مشرف منصة نشطاً.",
  "platformCompanies.error.OWNER_MUST_BE_ADMIN":
    "يجب أن يحمل الحساب دور مدير في الشركة قبل تعيينه مالكاً أساسياً.",
  "platformCompanies.error.OWNER_MUST_BE_ACTIVE":
    "يجب أن يكون الحساب نشطاً قبل تعيينه مالكاً أساسياً للشركة.",
  "platformCompanies.error.OWNER_MUST_NOT_BE_PLATFORM_ADMIN":
    "لا يمكن تعيين حساب مشرف منصة مالكاً أساسياً للشركة.",
  "platformCompanies.error.COMPANY_OWNER_PROTECTED":
    "هذا حساب المالك الأساسي للشركة ولا يمكن حذفه أو إيقافه أو تغيير دوره إلا من إدارة المنصة.",
  "platformCompanies.error.PLATFORM_ADMIN_PROTECTED":
    "لا يمكن حذف حساب مشرف منصة من قائمة حسابات الشركة.",
};
