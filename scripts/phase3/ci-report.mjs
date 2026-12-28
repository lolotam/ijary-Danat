import { createInterface } from "node:readline";

const evidence =
  /^P3 (SC-00[2-6]|SC-015|T077|T090|T104|RECOVERY)((?: [a-z][a-z_0-9]{0,31}=\d{1,10}(?:\.\d{1,4})?){1,16})$/u;
const checkpoint = /^P3 FAIL (SC-00[2-6]|SC-015|T077|T090|T104)(\.\d{1,2}(?:-\d{1,2})?)?(?:\s|$)/u;
const safeCodes = new Set([
  "ENVIRONMENT",
  "DATABASE",
  "SYNTHETIC_FIXTURES",
  "PROVIDER_LISTENER",
  "CHROME",
  "STAFF_SIGN_IN",
  "WORKER_START",
  "SC-003_CONFIRMATION",
  "SC-003_DELIVERY",
  "SC-004_CONFIRMATION",
  "SC-004_NOTICE",
  "SC-006_OVERLAP",
  "SC-006_DELIVERY",
  "RECOVERY",
  "CHROME_CLEANUP",
  "PROVIDER_CLEANUP",
  "WORKER_CLEANUP",
  "DATABASE_CLEANUP",
  "WORKER_PRELOAD_ENV",
  "فحص عقد CI المعزول",
  "الاتصال بقاعدة الاختبار المحلية",
  "تهيئة مشرف مصطنع في GoTrue",
  "تشغيل Chrome المعزول",
  "فتح سياق المنصة",
  "فتح سياق دخول acme",
  "فتح سياق دخول beta",
  "فتح سياق الدعم المعزول",
]);

/** يطبع أرقام الأدلة أو معرّف الخطوة فقط، دون تمرير سجلات الاختبار أو تفاصيل الاستثناء. */
function printSafeEvidence(line) {
  const metric = evidence.exec(line);
  if (metric) {
    process.stdout.write(`P3 ${metric[1]}${metric[2]}\n`);
    return;
  }
  const failed = checkpoint.exec(line);
  if (failed) {
    process.stdout.write(`P3 FAIL ${failed[1]}${failed[2] ?? ""}\n`);
    return;
  }
  const errorCode = line.startsWith("P3 FAIL ") && line.slice(8);
  if (safeCodes.has(errorCode)) process.stdout.write(`P3 FAIL ${errorCode}\n`);
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  printSafeEvidence(line);
}
