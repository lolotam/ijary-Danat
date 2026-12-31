import {
  companyHostBoundaries,
  companyIdentity,
  createCompany,
  enrollPlatformMfa,
  firstCompanyAccess,
  provisionAdmin,
} from "./auth-journeys.mjs";
import { platformChanges, supportChanges, verifyAudit } from "./auth-audit.mjs";
import { connectDb, isolatedContext, isolatedEnvironment, launchBrowser } from "./auth-runtime.mjs";

let checkpoint = "فحص عقد CI المعزول";

/** يسجّل اسم الخطوة من قائمة الرحلة الثابتة، دون إدراج قيم الطلبات أو الردود. */
async function step(name, run) {
  checkpoint = name;
  return run();
}

/** يبلغ عن آخر خطوة فقط؛ أخطاء المشغّل قد تحتوي على بيانات اعتماد أو روابط حساسة. */
function reportFailure() {
  process.stderr.write(`P3 FAIL ${checkpoint}\n`);
  process.exitCode = 1;
}

/** ينفّذ بوابتي القبول على المكدس المؤقت ثم يغلق المتصفح والاتصال. */
async function main() {
  const env = isolatedEnvironment();
  let db;
  let browser;
  try {
    db = await step("الاتصال بقاعدة الاختبار المحلية", () => connectDb(env));
    const admin = await step("تهيئة مشرف مصطنع في GoTrue", () => provisionAdmin(db));
    browser = await step("تشغيل Chrome المعزول", () => launchBrowser(env));
    const platform = await step("فتح سياق المنصة", async () =>
      (await isolatedContext(browser)).newPage(),
    );
    const mfaSecrets = await enrollPlatformMfa(platform, db, admin, step);
    const acme = await step("T104.2 إنشاء acme وإظهار كلمة مرورها مرة واحدة", async () =>
      companyIdentity(db, await createCompany(platform, "acme")),
    );
    const company = await step("فتح سياق دخول acme", async () =>
      (await isolatedContext(browser)).newPage(),
    );
    const access = await firstCompanyAccess(company, db, acme, step);
    await company.context().close();
    process.stdout.write(
      `P3 SC-002 company_create_ms=${acme.durationMs} first_admin_access_ms=${access.durationMs}\n`,
    );

    const beta = await step("T090.4 إنشاء beta باسم مستخدم مشترك", async () =>
      companyIdentity(db, await createCompany(platform, "beta")),
    );
    const other = await step("فتح سياق دخول beta", async () =>
      (await isolatedContext(browser)).newPage(),
    );
    await companyHostBoundaries(other, acme, beta, access.replacement, step);
    await other.context().close();
    process.stdout.write(
      `P3 T090 companies=2 forced_password_changes=1 unknown_hosts_rejected=1\n`,
    );

    await platformChanges(platform, acme, step);
    const support = await step("فتح سياق الدعم المعزول", async () =>
      (await isolatedContext(browser)).newPage(),
    );
    const supportToken = await supportChanges(platform, support, acme, beta, db, step);
    const secrets = [
      admin.password,
      acme.password,
      beta.password,
      access.replacement,
      supportToken,
      ...mfaSecrets,
      ...[
        "SUPABASE_PUBLISHABLE_KEY",
        "SUPABASE_SERVICE_ROLE_KEY",
        "SUPABASE_JWT_SECRET",
        "INTEGRATIONS_MASTER_KEY",
        "MFA_RECOVERY_CODE_PEPPER",
        "RESEND_API_KEY",
        "EVOLUTION_API_KEY",
      ].map((key) => process.env[key]),
    ].filter(Boolean);
    const count = await step("SC-015 تطابق السجلات والفاعل وغياب الأسرار", () =>
      verifyAudit(platform, db, admin, acme, beta, secrets),
    );
    process.stdout.write(`P3 SC-015 platform_audits=${count} mirrored_company_audits=1\n`);
    process.stdout.write("P3 T104 verified_totp_enrollments=1 companies=2\n");
  } finally {
    await Promise.all([browser?.close(), db?.end()]);
  }
}

process.on("unhandledRejection", reportFailure);
process.on("uncaughtException", reportFailure);
await main().catch(reportFailure);
