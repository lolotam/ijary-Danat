import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { importRpcDiagnosticCodes } from "./worker-import-diagnostics.mjs";
import { companyOrigin, localApi, requireIsolated, workerEnvironment } from "./worker-safety.mjs";

const slowMs = 10_000;

/** يفشل عند غياب الدليل المطلوب دون إظهار قيم البيانات أو نص الأخطاء الخام. */
export function check(value) {
  if (!value) throw new Error("ASSERTION");
}

/** ينتظر دليلًا قابلاً للرصد حتى الموعد النهائي بدل الاعتماد على نوم ثابت. */
export async function poll(probe, { timeout = 30_000, interval = 100 } = {}) {
  const deadline = performance.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(interval);
  } while (performance.now() < deadline);
  throw new Error("TIMEOUT");
}

/** يقيد عملية التشغيل بالعامل الذي أنشأه الاختبار ولا يمس أي عامل آخر. */
export function startTestWorker(importScope) {
  requireIsolated();
  const child = spawn(
    "bun",
    [
      "--no-env-file",
      "--no-install",
      "--preload",
      "./scripts/phase3/worker-preload.mjs",
      "run",
      "src/worker/main.ts",
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        ...workerEnvironment(),
        ...(importScope && { PHASE3_SC006_REQUEST: JSON.stringify(importScope) }),
      },
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    },
  );
  const diagnostics = createInterface({ input: child.stdio[3], crlfDelay: Infinity });
  diagnostics.on("error", () => diagnostics.close());
  diagnostics.on("line", (code) => {
    if (importRpcDiagnosticCodes.has(code)) console.error(`P3 FAIL ${code}`);
  });
  let outcome;
  const exited = new Promise((resolve) => {
    child.once("error", () => {
      outcome = { error: true };
      resolve(outcome);
    });
    child.once("exit", (code, signal) => {
      outcome = { code, signal };
      resolve(outcome);
    });
  });
  return {
    /** يتأكد أن العامل لم يخرج قبل مشاهدة الدليل. */
    checkRunning() {
      check(!outcome);
    },
    /** يوقف العامل الابن وينتظر خروجه؛ يقتل هذا الابن فقط إذا علق إغلاقه. */
    async stop() {
      if (!outcome) child.kill("SIGTERM");
      const result = await Promise.race([exited, delay(20_000, null, { ref: false })]);
      if (result) return result;
      child.kill("SIGKILL");
      await exited;
      throw new Error("WORKER_STOP_TIMEOUT");
    },
  };
}

/** يشغّل Chrome ببيئة محدودة ويحصر التجاوز المباشر للوكيل في شركتي الاختبار وواجهة API. */
export async function launchBrowser(alphaSlug, betaSlug) {
  requireIsolated();
  check(alphaSlug !== betaSlug);
  const allowedHosts = [companyOrigin(alphaSlug), companyOrigin(betaSlug), localApi].map(
    (origin) => new URL(origin).host,
  );
  check(process.env.PHASE3_MODULES && isAbsolute(process.env.PHASE3_MODULES));
  const { chromium } = createRequire(join(process.env.PHASE3_MODULES, "package.json"))(
    "playwright-core",
  );
  // قد تتجاوز التحويلات route، لكن Chrome يرسل وجهاتها غير المسموح بها إلى وكيل لا يمرّر الطلبات.
  const denyProxy = createServer((_request, response) => response.writeHead(403).end());

  /** يحرر الوكيل حتى لو بقيت له اتصالات مفتوحة عند خروج المتصفح. */
  function closeProxy() {
    denyProxy.close();
    denyProxy.closeAllConnections();
  }

  try {
    const listening = once(denyProxy, "listening");
    denyProxy.listen(0, "127.0.0.1");
    await listening;
    const browser = await chromium.launch({
      executablePath: process.env.CHROME_BIN,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      args: [
        `--proxy-server=http://127.0.0.1:${denyProxy.address().port}`,
        `--proxy-bypass-list=<-loopback>;${allowedHosts.join(";")}`,
        "--disable-background-networking",
        "--host-resolver-rules=MAP *.localhost 127.0.0.1, MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    });
    browser.once("disconnected", closeProxy);
    return browser;
  } catch (error) {
    closeProxy();
    throw error;
  }
}

/** يعزل جلسة كل شركة ويسمح لها ولواجهة API المحلية بالاتصال المباشر فقط. */
export async function openCompanyPage(browser, slug) {
  requireIsolated();
  const origins = new Set([companyOrigin(slug), localApi]);
  const socketOrigins = new Set([...origins].map((origin) => origin.replace(/^http:/u, "ws:")));
  const context = await browser.newContext({
    serviceWorkers: "block",
    locale: "en-US",
    viewport: { width: 1440, height: 900 },
  });
  context.setDefaultTimeout(10_000);
  await context.route("**/*", (route) =>
    origins.has(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort("blockedbyclient"),
  );
  await context.routeWebSocket(/.*/, (socket) => {
    if (socketOrigins.has(new URL(socket.url()).origin)) socket.connectToServer();
    else void socket.close();
  });
  await context.addInitScript(() => localStorage.setItem("ermp.locale", "en"));
  return context.newPage();
}

/** يقرأ طلب المزود الوهمي بحد حجمي دون الاحتفاظ بالنص أو المرفقات أو رؤوس الطلب. */
async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error("FAKE_BODY_SIZE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** يعيد الحد الأدنى من استجابة API الوهمية دون تسجيل بيانات الطلب. */
function reply(response, code, body) {
  if (!response.destroyed)
    response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** يشغّل مزودَي الاختبار محليًا ويحفظ أزمنة بدء/قبول كل محاولة معرّفة. */
export async function startFakeProviders(fixtures) {
  requireIsolated();
  const allowed = new Map([
    [fixtures.recovery.email, 0],
    [fixtures.fairnessEmail, slowMs],
  ]);
  for (const sample of fixtures.samples) {
    allowed.set(sample.email, slowMs);
    allowed.set(sample.number, slowMs);
  }
  const events = [];
  const closeSignal = new AbortController();
  const instance = fixtures.alpha.slug;
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => reply(response, 400, {}));
  });

  /** يؤخّر الرد النهائي 10 ثوانٍ كاملة للعينات المقاسة ولا يحاكي أي مزوّد خارجي. */
  async function handle(request, response) {
    if (request.method === "GET" && request.url === `/instance/connectionState/${instance}`) {
      reply(response, 200, { instance: { state: "open" } });
      return;
    }
    if (request.method !== "POST") return reply(response, 404, {});
    const kind =
      request.url === "/resend/emails"
        ? "email"
        : request.url === `/message/sendText/${instance}`
          ? "text"
          : request.url === `/message/sendMedia/${instance}`
            ? "media"
            : null;
    if (!kind) return reply(response, 404, {});
    const body = await readJson(request);
    const recipient = kind === "email" && body.to?.length === 1 ? body.to[0] : body.number;
    if (!allowed.has(recipient)) return reply(response, 400, {});
    const started = performance.now();
    const event = {
      kind,
      recipient,
      id: randomUUID(),
      startedAt: Date.now(),
      acceptedAt: null,
      delayMs: null,
    };
    events.push(event);
    const deadline = started + allowed.get(recipient);
    for (
      let remaining = deadline - performance.now();
      remaining > 0;
      remaining = deadline - performance.now()
    ) {
      await delay(Math.ceil(remaining), null, { signal: closeSignal.signal });
    }
    if (response.destroyed) return;
    event.delayMs = performance.now() - started;
    event.acceptedAt = Date.now();
    reply(
      response,
      200,
      kind === "email" ? { id: event.id } : { key: { id: event.id, fromMe: true } },
    );
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(18081, "127.0.0.1", resolve);
  });
  return {
    events,
    /** يقطع انتظار الردود الوهمية ويحرر منفذ هذا الاختبار فقط. */
    async close() {
      closeSignal.abort();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
