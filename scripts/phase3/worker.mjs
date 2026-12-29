import { localDatabase, requireIsolated } from "./worker-safety.mjs";
import { provisionFixtures } from "./worker-fixtures.mjs";
import {
  launchBrowser,
  openCompanyPage,
  startFakeProviders,
  startTestWorker,
} from "./worker-runtime.mjs";
import {
  proveAnnualGeneration,
  proveDeferredSend,
  proveFairness,
  proveRecovery,
  signIn,
} from "./worker-scenarios.mjs";

/** يشغّل سيناريوهات Phase 1b باستثناء SC-005، ولا ينشر إلا اسم المرحلة والقياسات المجمّعة. */
async function main() {
  let db;
  let browser;
  let fake;
  let child;
  let stage = "ENVIRONMENT";
  const worker = {
    /** يبدأ العامل عند غيابه، كي لا تتنافس نسختان من عامل الاختبار. */
    start(importScope) {
      child ??= startTestWorker(importScope);
    },
    /** ينتظر خروج العامل الخاص بهذا الاختبار قبل السماح بإعادة تشغيله. */
    async stop() {
      if (!child) return;
      try {
        return await child.stop();
      } finally {
        child = undefined;
      }
    },
    /** يوقف انتظار السيناريو إذا خرج العامل بدل أن يخفي خروجه خلف انتهاء المهلة. */
    checkRunning() {
      if (!child) throw new Error("WORKER_NOT_RUNNING");
      child.checkRunning();
    },
  };

  /** يسجل اسم الخطوة الثابت فقط ويترك الاختبارات المستقلة التالية تعمل. */
  async function step(name, run) {
    try {
      await run();
    } catch {
      console.error(`P3 FAIL ${name}`);
      process.exitCode = 1;
    }
  }

  try {
    requireIsolated();
    const dbOptions = localDatabase();
    stage = "DATABASE";
    const { default: pg } = await import("pg");
    db = new pg.Client({ ...dbOptions, connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
    db.on("error", () => {
      process.exitCode = 1;
    });
    await db.connect();
    stage = "SYNTHETIC_FIXTURES";
    const fixtures = await provisionFixtures(db);
    stage = "PROVIDER_LISTENER";
    fake = await startFakeProviders(fixtures);
    stage = "CHROME";
    browser = await launchBrowser(fixtures.alpha.slug, fixtures.beta.slug);
    const alphaPage = await openCompanyPage(browser, fixtures.alpha.slug);
    const betaPage = await openCompanyPage(browser, fixtures.beta.slug);
    stage = "STAFF_SIGN_IN";
    await signIn(alphaPage, fixtures.alpha);
    await signIn(betaPage, fixtures.beta);
    stage = "WORKER_START";
    worker.start(fixtures.batch.requestScope);
    const scenario = { db, fixtures, alphaPage, betaPage, fake, worker, step };
    await proveAnnualGeneration(scenario);
    await proveFairness(scenario);
    await step("RECOVERY", () => proveRecovery(scenario));
    await proveDeferredSend(scenario);
  } catch {
    console.error(`P3 FAIL ${stage}`);
    process.exitCode = 1;
  } finally {
    await step("CHROME_CLEANUP", () => browser?.close());
    await step("PROVIDER_CLEANUP", () => fake?.close());
    await step("WORKER_CLEANUP", async () => {
      if (child) await worker.stop();
    });
    await step("DATABASE_CLEANUP", () => db?.end());
  }
}

await main();
