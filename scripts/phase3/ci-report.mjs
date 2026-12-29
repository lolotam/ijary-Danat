import { createInterface } from "node:readline";

import { importRpcDiagnosticCodes } from "./worker-import-diagnostics.mjs";
import { isProfileLine } from "./worker-sql-profile.mjs";

const requiredEvidence = new Map([
  [
    "auth",
    [
      ["SC-002", "company_create_ms first_admin_access_ms"],
      ["T090", "companies forced_password_changes unknown_hosts_rejected"],
      ["SC-015", "platform_audits mirrored_company_audits"],
      ["T104", "verified_totp_enrollments companies"],
    ],
  ],
  [
    "worker",
    [
      ["RECOVERY", "pending succeeded deliveries confirmation_ms"],
      ["SC-003", "samples p95_ms queued_observed"],
      ["SC-003", "sent_email sent_whatsapp provider_delay_ms"],
      ["SC-004", "contracts created skipped failed confirmation_ms"],
      [
        "SC-006",
        "batches imported notification_enqueued_during_import delivery_ms import_timeout_ms beta_timeout_unchanged",
      ],
    ],
  ],
]);

const safeCodes = new Map([
  [
    "auth",
    new Set([
      "فحص عقد CI المعزول",
      "الاتصال بقاعدة الاختبار المحلية",
      "تهيئة مشرف مصطنع في GoTrue",
      "تشغيل Chrome المعزول",
      "فتح سياق المنصة",
      "T104.1 كلمة المرور لا تفتح لوحة المنصة",
      "T104.1 عرض مفتاح تسجيل TOTP",
      "T104.1 تحقق GoTrue من رمز TOTP",
      "T104.1 حفظ العامل المؤكد في GoTrue",
      "T104.1 عرض رموز الاستعادة",
      "T104.1 فتح اللوحة قبل تأكيد رموز الاستعادة",
      "T104.1 فتح اللوحة بعد تأكيد رموز الاستعادة",
      "T104.2 إنشاء acme وإظهار كلمة مرورها مرة واحدة",
      "فتح سياق دخول acme",
      "T090.3 اسم الشركة وشعارها",
      "T090.3 ظهور شاشة تغيير كلمة المرور الإجباري",
      "T090.3 حفظ كلمة المرور الجديدة",
      "T090.3 الوصول الأول بكلمة المرور الجديدة",
      "T090.4 إنشاء beta باسم مستخدم مشترك",
      "فتح سياق دخول beta",
      "T090.4-5 اسم مشترك ورفض اعتماد الشركة الأخرى",
      "T090.6 المضيف المجهول",
      "T104.11 تعديل الوحدات الوظيفية",
      "T104.11 تعديل الحد",
      "T104.11 تسجيل الاشتراك",
      "T104.11 تعليق الشركة وإعادة تفعيلها",
      "فتح سياق الدعم المعزول",
      "T104.11 بدء جلسة الدعم",
      "T104.11 إجراء دعم مدقّق وقراءة معزولة",
      "T104.11 إنهاء جلسة الدعم",
      "SC-015 تطابق السجلات والفاعل وغياب الأسرار",
    ]),
  ],
  [
    "worker",
    new Set([
      "ENVIRONMENT",
      "DATABASE",
      "SYNTHETIC_FIXTURES",
      "PROVIDER_LISTENER",
      "CHROME",
      "STAFF_SIGN_IN",
      "WORKER_START",
      "INVOICE_SEND_ROW",
      "INVOICE_SEND_ACTION",
      "INVOICE_SEND_DIALOG",
      "INVOICE_SEND_CONFIRMATION",
      ...importRpcDiagnosticCodes,
      "SC-006_IMPORT_RETRY_LOST_BATCH",
      "SC-006_IMPORT_NO_COMMIT",
      "SC-006_IMPORT_ROWS_COMMITTED",
      "SC-006_IMPORT_ROW_COUNT",
      "SC-006_IMPORT_RESULT_COUNTS",
      "SC-003_FIRST_QUEUED",
      "SC-003_CONFIRMATION",
      "SC-003_DELIVERY",
      "SC-003_DELIVERY_ROWS",
      "DELIVERY_WHATSAPP_PARTIAL",
      "DELIVERY_EMAIL_STATE",
      "DELIVERY_WHATSAPP_STATE",
      "DELIVERY_PROVIDER_PARTS",
      "DELIVERY_PROVIDER_IDS",
      "DELIVERY_PROVIDER_TIMING",
      "SC-004_CONFIRMATION",
      "SC-004_NOTICE",
      "SC-006_TIMEOUT_SETUP",
      "SC-006_IMPORT_ENQUEUE",
      "SC-006_IMPORT_ACTIVE",
      "SC-006_NOTIFICATION_ENQUEUE",
      "SC-006_OVERLAP",
      "SC-006_DELIVERY",
      "SC-006_IMPORT_RESULT",
      "SC-006_OVERLAP_ATTRIBUTION",
      "RECOVERY",
      "CHROME_CLEANUP",
      "PROVIDER_CLEANUP",
      "WORKER_CLEANUP",
      "DATABASE_CLEANUP",
      "WORKER_PRELOAD_ENV",
    ]),
  ],
]);

/** يطابق سجلًا كاملًا من مخطط الرحلة؛ لا تُقبل أسماء قياسات أو قيم نصية من السجل. */
function matchesEvidence(line, criterion, fields) {
  const [prefix, id, ...metrics] = line.split(" ");
  if (prefix !== "P3" || id !== criterion) return false;
  const keys = fields.split(" ");
  if (metrics.length !== keys.length) return false;
  return metrics.every((metric, index) => {
    const [key, value, ...extra] = metric.split("=");
    return key === keys[index] && extra.length === 0 && /^\d{1,10}(?:\.\d{1,4})?$/u.test(value);
  });
}

const journey = process.argv[2];
const required = requiredEvidence.get(journey);
if (!required) {
  process.stderr.write("P3 FAIL INVALID_JOURNEY\n");
  process.exit(1);
}
const allowedFailures = safeCodes.get(journey);
const seen = new Set();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (journey === "worker" && line.startsWith("P3 SC-006-PROFILE") && isProfileLine(line)) {
    process.stdout.write(`${line}\n`);
    continue;
  }
  if (line.startsWith("P3 FAIL ") && allowedFailures.has(line.slice(8))) {
    process.stdout.write(`${line}\n`);
    process.exitCode = 1;
    continue;
  }
  const index = required.findIndex(([criterion, fields]) =>
    matchesEvidence(line, criterion, fields),
  );
  if (index !== -1 && !seen.has(index)) {
    seen.add(index);
    process.stdout.write(`${line}\n`);
  }
}
for (const [index, [criterion, fields]] of required.entries()) {
  if (seen.has(index)) continue;
  process.stdout.write(`P3 FAIL MISSING_EVIDENCE ${criterion} ${fields}\n`);
  process.exitCode = 1;
}
