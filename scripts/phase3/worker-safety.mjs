export const localApi = "http://127.0.0.1:54321";
export const fakeOrigin = "http://127.0.0.1:18081";

const workerKeys = [
  "CI",
  "PHASE3_ISOLATED",
  "PATH",
  "HOME",
  "TMPDIR",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_JWT_SECRET",
  "INTEGRATIONS_MASTER_KEY",
  "MFA_RECOVERY_CODE_PEPPER",
  "REDIS_URL",
  "PLATFORM_ROOT_HOST",
  "PLATFORM_ADMIN_HOST",
  "PLATFORM_EMAIL_PROVIDER",
  "PLATFORM_EMAIL_FROM",
  "RESEND_API_KEY",
  "EVOLUTION_API_URL",
  "EVOLUTION_API_KEY",
  "CHROME_BIN",
  "CHROMIUM_PATH",
  "CRON_SECRET",
];

/** يرفض أي تشغيل لا يطابق عقد الخدمات المحلية المعزولة. */
export function requireIsolated(env = process.env) {
  const allowed =
    env.CI === "true" &&
    env.PHASE3_ISOLATED === "1" &&
    env.SUPABASE_URL === localApi &&
    env.REDIS_URL === "redis://127.0.0.1:56380" &&
    env.EVOLUTION_API_URL === fakeOrigin &&
    env.PLATFORM_ROOT_HOST === "localhost" &&
    env.PLATFORM_ADMIN_HOST === "admin.localhost" &&
    env.PLATFORM_EMAIL_PROVIDER === "resend" &&
    env.PLATFORM_EMAIL_FROM === "notify@example.invalid" &&
    env.CHROME_BIN?.startsWith("/") &&
    env.CHROMIUM_PATH === env.CHROME_BIN &&
    env.SUPABASE_PUBLISHABLE_KEY &&
    env.SUPABASE_SERVICE_ROLE_KEY &&
    env.SUPABASE_JWT_SECRET &&
    env.INTEGRATIONS_MASTER_KEY &&
    env.MFA_RECOVERY_CODE_PEPPER &&
    env.RESEND_API_KEY &&
    env.EVOLUTION_API_KEY &&
    env.CRON_SECRET?.length >= 16;
  if (!allowed) throw new Error("ISOLATED_ENV");
}

/** يقرأ عنوان Postgres الثابت دون تمرير معامِلات اتصال من البيئة. */
export function localDatabase(env = process.env) {
  requireIsolated(env);
  const db = new URL(env.PHASE3_DB_URL);
  if (
    !["postgres:", "postgresql:"].includes(db.protocol) ||
    db.username !== "postgres" ||
    !db.password ||
    db.hostname !== "127.0.0.1" ||
    db.port !== "54322" ||
    db.pathname !== "/postgres" ||
    db.search ||
    db.hash
  )
    throw new Error("ISOLATED_DB");
  return {
    host: db.hostname,
    port: Number(db.port),
    database: "postgres",
    user: db.username,
    password: decodeURIComponent(db.password),
    ssl: false,
  };
}

/** يمرر للعامل إعدادات العقد فقط دون تحميل ملفات البيئة أو وراثة إعدادات المزوّدين الآخرين. */
export function workerEnvironment() {
  requireIsolated();
  return Object.fromEntries(
    workerKeys
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
}

/** يحصر اتصالات Chrome والعامل في أسماء وعناوين loopback المصرّح بها. */
export function isLoopback(url, protocols) {
  return (
    protocols.includes(url.protocol) &&
    !url.username &&
    !url.password &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      /^[a-z0-9-]+\.localhost$/u.test(url.hostname))
  );
}

/** يحصر روابط الشركة في النطاق الاصطناعي الذي أنشأه الاختبار. */
export function companyOrigin(slug) {
  if (!/^p3worker-[a-f0-9]{12}-[ab]$/u.test(slug)) throw new Error("ISOLATED_COMPANY");
  return `http://${slug}.localhost:8080`;
}
