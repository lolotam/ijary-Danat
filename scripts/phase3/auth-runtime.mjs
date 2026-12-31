import { createServer } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { isAbsolute, join } from "node:path";

export const platformOrigin = "http://admin.localhost:8080";
export const authOrigin = "http://127.0.0.1:54321";

/** يبني عنوان شركة الاختبار على خادم الويب المؤقت. */
export function companyOrigin(slug) {
  return `http://${slug}.localhost:8080`;
}

/** يفشل دون طباعة القيم التي دخلت في التحقق. */
export function check(condition) {
  if (!condition) throw new Error("P3 assertion");
}

/** يرفض بيئة غير معزولة قبل استيراد مكتبات الاختبار أو فتح أي اتصال. */
export function isolatedEnvironment() {
  check(process.env.CI === "true" && process.env.PHASE3_ISOLATED === "1");
  check(process.env.PLATFORM_ROOT_HOST === "localhost");
  check(process.env.PLATFORM_ADMIN_HOST === "admin.localhost");
  check(process.env.SUPABASE_URL === authOrigin);
  check(process.env.REDIS_URL === "redis://127.0.0.1:56380");
  check(!process.env.VITE_SUPABASE_URL || process.env.VITE_SUPABASE_URL === authOrigin);
  const db = new URL(process.env.PHASE3_DB_URL);
  check(db.protocol === "postgres:" || db.protocol === "postgresql:");
  check(db.host === "127.0.0.1:54322" && db.pathname === "/postgres");
  check(db.username === "postgres" && db.password && !db.search && !db.hash);
  check(isAbsolute(process.env.CHROME_BIN ?? "") && isAbsolute(process.env.PHASE3_MODULES ?? ""));
  check(!process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG);
  check(process.env.NODE_USE_ENV_PROXY !== "1" && !process.execArgv.includes("--use-env-proxy"));
  check(!process.env.NODE_OPTIONS?.includes("--use-env-proxy"));
  for (const key of [
    "SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_JWT_SECRET",
    "INTEGRATIONS_MASTER_KEY",
    "MFA_RECOVERY_CODE_PEPPER",
  ]) {
    check(process.env[key]);
  }
  return { db, chrome: process.env.CHROME_BIN, modules: process.env.PHASE3_MODULES };
}

/** يفتح اتصال Postgres بخيارات صريحة حتى لا تغيّر معاملات الرابط وجهته. */
export async function connectDb({ db }) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    host: "127.0.0.1",
    port: 54322,
    database: "postgres",
    user: "postgres",
    password: decodeURIComponent(db.password),
    ssl: false,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}

/** يشغّل Chrome المثبّت مسبقًا دون تمرير مفاتيح البيئة إلى عمليته. */
export async function launchBrowser({ chrome, modules }) {
  const require = createRequire(join(modules, "package.json"));
  const { chromium } = require("playwright-core");
  // إعادة التوجيه قد تتجاوز route؛ الوكيل المحلي يرفض كل اتصال غير حلقي دون تمريره.
  const denyProxy = createServer((_request, response) => response.writeHead(403).end());
  denyProxy.listen(0, "127.0.0.1");
  await once(denyProxy, "listening");
  try {
    const browser = await chromium.launch({
      executablePath: chrome,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" },
      args: [
        `--proxy-server=http://127.0.0.1:${denyProxy.address().port}`,
        `--proxy-bypass-list=<-loopback>;${[...origins].map((origin) => new URL(origin).host).join(";")}`,
        "--host-resolver-rules=MAP *.localhost 127.0.0.1, MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    });
    browser.once("disconnected", () => denyProxy.close());
    return browser;
  } catch (error) {
    denyProxy.close();
    throw error;
  }
}

const origins = new Set([
  authOrigin,
  platformOrigin,
  companyOrigin("acme"),
  companyOrigin("beta"),
  companyOrigin("nothing"),
]);

/** يفتح سياقًا بلا آثار محفوظة، ويمنع الطلبات خارج عناوين الرحلة. */
export async function isolatedContext(browser) {
  const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US" });
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(20_000);
  await context.route("**/*", (route) => {
    const allowed = origins.has(new URL(route.request().url()).origin);
    return allowed ? route.continue() : route.abort("blockedbyclient");
  });
  await context.routeWebSocket("**/*", (socket) => {
    const url = new URL(socket.url());
    if (url.protocol === "ws:" && url.host === "127.0.0.1:54321") socket.connectToServer();
    else return socket.close();
  });
  await context.addInitScript(() => {
    window.localStorage.setItem("ermp.locale", "en");
  });
  return context;
}

/** يستدعي واجهة Supabase المحلية دون اتباع أي إعادة توجيه ودون تسجيل الرد. */
export function localApi(path, { method = "GET", bearer, body } = {}) {
  const url = new URL(path, authOrigin);
  check(url.origin === authOrigin);
  const key = process.env.SUPABASE_PUBLISHABLE_KEY;
  return fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      apikey: path === "/auth/v1/admin/users" ? bearer : key,
      Authorization: `Bearer ${bearer ?? key}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** يختار زرًا بعنوان مطابق داخل الصفحة أو الحوار الحالي. */
export function button(scope, name) {
  return scope.getByRole("button", { name, exact: true });
}

/** ينتظر ظهور نص تأكيد محدد دون طباعة محتوى الصفحة. */
export function visible(scope, text) {
  return scope.getByText(text, { exact: true }).waitFor({ state: "visible" });
}
