import { setTimeout as delay } from "node:timers/promises";
import { contractCount, enqueueForCompany, importCount, sampleCount } from "./worker-fixtures.mjs";
import { importTimeoutMs, installImportTimeout } from "./worker-import-timeout.mjs";
import { check, poll } from "./worker-runtime.mjs";
import { beginImportSqlProfile } from "./worker-sql-profile.mjs";

const queuedCopy = "The invoice was queued and has not been sent yet.";

/** يدخل باستخدام النموذج الحقيقي وينتظر الانتقال إلى لوحة الشركة نفسها. */
export async function signIn(page, company) {
  await page.goto(`${company.origin}/auth`, { waitUntil: "domcontentloaded" });
  await page.locator("#identifier").fill(company.username);
  await page.locator("#password").fill(company.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(
    (url) => url.origin === company.origin && /^\/admin\/?$/.test(url.pathname),
  );
}

/** يفتح صفحة الفواتير بالمرشّحات الفعلية دون قياس زمن الانتقال إلى الصفحة. */
async function openInvoices(page, company, year, month) {
  await page.goto(
    `${company.origin}/admin/invoices?year=${year}${month ? `&month=${month}` : ""}`,
    { waitUntil: "domcontentloaded" },
  );
  await page.getByRole("heading", { name: "Monthly invoices", exact: true }).waitFor();
}

/** يقيس تأكيد الواجهة بعد النقر ولا يقبل إشعارًا متبقيًا من فاتورة سابقة. */
async function confirmInvoice(page, invoice, both) {
  let stage = "INVOICE_SEND_ROW";
  try {
    const feedback = page.getByText(queuedCopy, { exact: true });
    await feedback.waitFor({ state: "hidden" });
    await page.getByPlaceholder("Search by invoice code or tenant…").fill(invoice.code);
    const row = page
      .getByRole("row")
      .filter({ has: page.getByText(invoice.code, { exact: true }) });
    await row.waitFor();
    stage = "INVOICE_SEND_ACTION";
    await row.getByRole("button", { name: "Send invoice to tenant", exact: true }).click();
    stage = "INVOICE_SEND_DIALOG";
    const dialog = page.getByRole("dialog", { name: `Send invoice ${invoice.code}` });
    if (both)
      await dialog.locator("label").filter({ hasText: "WhatsApp" }).getByRole("checkbox").check();
    const send = dialog.getByRole("button", { name: "Send", exact: true });
    await send.click({ trial: true });
    stage = "INVOICE_SEND_CONFIRMATION";
    const start = performance.now();
    await send.click();
    await feedback.waitFor({ state: "visible" });
    await dialog.waitFor({ state: "hidden" });
    return performance.now() - start;
  } catch {
    console.error(`P3 FAIL ${stage}`);
    throw new Error(stage);
  }
}

/** يربط صفوف الإرسال بالفواتير والشركة المقاسة وحدها. */
async function invoiceNotices(db, company, invoiceIds) {
  return (
    await db.query(
      `select invoice_id, channel, state, sent_at, provider_message_id,
        error_code = 'partial_send' as partial_send
    from public.notifications where company_id = $1 and invoice_id = any($2::uuid[])
    and type = 'document_send'`,
      [company.companyId, invoiceIds],
    )
  ).rows;
}

/** يقرأ طلب إرسال الفاتورة من outbox مع حالته، لا من نجاح استجابة الواجهة فقط. */
async function invoiceJobs(db, company, invoiceIds) {
  return (
    await db.query(
      `select id, status, attempts, payload ->> 'invoiceId' as invoice_id,
    payload ->> 'channel' as channel from public.job_requests
    where company_id = $1 and kind = 'invoice.send' and payload ->> 'invoiceId' = any($2::text[])`,
      [company.companyId, invoiceIds],
    )
  ).rows;
}

/** يبلّغ عن مرحلة التسليم بقيمة ثابتة دون طباعة صف أو معرف مزوّد. */
function checkDelivery(condition, stage) {
  if (!condition) console.error(`P3 FAIL ${stage}`);
  check(condition);
}

/** يطابق كل جزء مع ردّ المزود بالترتيب؛ يقاس تأخير المزود بساعة رتيبة محلية. */
function proveDelivery(row, events, recipient, channel, minDelay) {
  const calls = events.filter((event) => event.recipient === recipient);
  const idList = row.provider_message_id?.split(",") ?? [];
  checkDelivery(
    row.channel === channel && row.state === "sent" && row.sent_at,
    row.partial_send
      ? "DELIVERY_WHATSAPP_PARTIAL"
      : channel === "email"
        ? "DELIVERY_EMAIL_STATE"
        : "DELIVERY_WHATSAPP_STATE",
  );
  checkDelivery(
    channel === "email"
      ? calls.length === 1 && calls[0].kind === "email"
      : calls[0]?.kind === "text" && calls.slice(1).every(({ kind }) => kind === "media"),
    "DELIVERY_PROVIDER_PARTS",
  );
  checkDelivery(
    calls.length === idList.length && calls.every(({ id }, index) => id === idList[index]),
    "DELIVERY_PROVIDER_IDS",
  );
  checkDelivery(
    calls.every(
      ({ acceptedAt, startedAt, delayMs }, index) =>
        acceptedAt !== null &&
        delayMs !== null &&
        delayMs >= minDelay &&
        (index === 0 || startedAt >= calls[index - 1].acceptedAt) &&
        row.sent_at.getTime() >= acceptedAt,
    ),
    "DELIVERY_PROVIDER_TIMING",
  );
  return calls;
}

/** يثبت بقاء الإرسال معلقًا بعد خروج العامل وأن الاستئناف يسلّم مرة واحدة. */
export async function proveRecovery({ db, fixtures, alphaPage, fake, worker }) {
  const { alpha, year, recovery } = fixtures;
  await openInvoices(alphaPage, alpha, year, 1);
  try {
    const exit = await worker.stop();
    check(exit?.code === 0);
    const elapsed = await confirmInvoice(alphaPage, recovery, false);
    check(elapsed < 2000);
    const ids = [recovery.id];
    const [job] = await invoiceJobs(db, alpha, ids);
    check(job?.status === "pending" && job.attempts === 0 && job.channel === "email");
    await delay(1200);
    const stillPending = await invoiceJobs(db, alpha, ids);
    check(
      stillPending.length === 1 &&
        stillPending[0].id === job.id &&
        stillPending[0].status === "pending",
    );
    check(!fake.events.some(({ recipient }) => recipient === recovery.email));
    worker.start();
    await poll(async () => {
      worker.checkRunning();
      const [current] = await invoiceJobs(db, alpha, ids);
      const [notice] = await invoiceNotices(db, alpha, ids);
      return current?.id === job.id && current.status === "succeeded" && notice?.state === "sent";
    });
    await delay(2100);
    const jobs = await invoiceJobs(db, alpha, ids);
    const notices = await invoiceNotices(db, alpha, ids);
    check(
      jobs.length === 1 && jobs[0].id === job.id && jobs[0].attempts === 1 && notices.length === 1,
    );
    const { rows } = await db.query(
      `select status, attempts from public.job_requests
      where company_id = $1 and kind = 'notification.dispatch' and payload ->> 'notificationId' in (
        select id::text from public.notifications where company_id = $1 and invoice_id = $2)`,
      [alpha.companyId, recovery.id],
    );
    check(rows.length === 1 && rows[0].status === "succeeded" && rows[0].attempts === 1);
    proveDelivery(notices[0], fake.events, recovery.email, "email", 0);
    console.log(
      `P3 RECOVERY pending=1 succeeded=1 deliveries=1 confirmation_ms=${Math.round(elapsed)}`,
    );
  } finally {
    worker.start();
  }
}

/** يقيس p95 لعشرين نقرة مستقلة ثم يطلب الانتقال من queued إلى sent للمزوّدين الحقيقيين مع الحدود الوهمية. */
export async function proveDeferredSend({ db, fixtures, alphaPage, fake, worker, step }) {
  const { alpha, year, samples } = fixtures;
  const first = samples[0];
  const times = [];
  await step("SC-003_CONFIRMATION", async () => {
    await openInvoices(alphaPage, alpha, year, 1);
    for (const invoice of samples) {
      worker.checkRunning();
      times.push(await confirmInvoice(alphaPage, invoice, true));
      if (invoice === first) {
        try {
          await poll(
            async () => {
              const rows = await invoiceNotices(db, alpha, [first.id]);
              return rows.length === 2 && rows.every(({ state }) => state === "queued");
            },
            { timeout: 15_000, interval: 30 },
          );
        } catch {
          console.error("P3 FAIL SC-003_FIRST_QUEUED");
          throw new Error("SC-003_FIRST_QUEUED");
        }
      }
    }
    const ids = samples.map(({ id }) => id);
    const jobs = await invoiceJobs(db, alpha, ids);
    check(
      jobs.length === 2 * sampleCount &&
        ids.every((id) =>
          ["email", "whatsapp"].every(
            (channel) =>
              jobs.filter((job) => job.invoice_id === id && job.channel === channel).length === 1,
          ),
        ),
    );
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1];
    console.log(`P3 SC-003 samples=${times.length} p95_ms=${p95.toFixed(1)} queued_observed=2`);
    check(p95 < 2000);
  });
  await step("SC-003_DELIVERY", async () => {
    check(times.length === sampleCount);
    const ids = samples.map(({ id }) => id);
    const notices = await poll(
      async () => {
        worker.checkRunning();
        const rows = await invoiceNotices(db, alpha, ids);
        const terminal =
          rows.length === 2 * sampleCount &&
          rows.every(({ state }) =>
            ["sent", "failed", "needs_review", "skipped", "cancelled"].includes(state),
          );
        return terminal && rows;
      },
      { timeout: 180_000 },
    );
    for (const invoice of samples) {
      for (const channel of ["email", "whatsapp"]) {
        const matched = notices.filter(
          (row) => row.invoice_id === invoice.id && row.channel === channel,
        );
        checkDelivery(matched.length === 1, "SC-003_DELIVERY_ROWS");
        proveDelivery(
          matched[0],
          fake.events,
          channel === "email" ? invoice.email : invoice.number,
          channel,
          10_000,
        );
      }
    }
    console.log(
      `P3 SC-003 sent_email=${sampleCount} sent_whatsapp=${sampleCount} provider_delay_ms=10000`,
    );
  });
}

/** يثبت رجوع التحكم ثم يطابق الإشعار مع سنة كاملة منشأة لكل عقد من العقود الخمسمئة. */
export async function proveAnnualGeneration({ db, fixtures, betaPage, worker, step }) {
  const { beta, year } = fixtures;
  const target = year - 1;
  let elapsed;
  await step("SC-004_CONFIRMATION", async () => {
    await openInvoices(betaPage, beta, target);
    const generate = betaPage.getByRole("button", { name: "Generate invoices", exact: true });
    await generate.click();
    const dialog = betaPage.getByRole("alertdialog", {
      name: "Generate invoices through a target year",
    });
    await dialog.locator("#generate-through-year").click();
    await betaPage.getByRole("option", { name: String(target), exact: true }).click();
    const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
    await confirm.click({ trial: true });
    const start = performance.now();
    await confirm.click();
    await betaPage.getByText("Invoice generation is queued.", { exact: true }).waitFor();
    await dialog.waitFor({ state: "hidden" });
    await generate.click({ trial: true });
    elapsed = performance.now() - start;
    check(elapsed < 2000);
  });
  await step("SC-004_NOTICE", async () => {
    const job = await poll(
      async () => {
        worker.checkRunning();
        const { rows } = await db.query(
          `select id, status from public.job_requests where company_id = $1
        and requested_by = $2 and kind = 'invoices.generate' and payload ->> 'year' = $3`,
          [beta.companyId, beta.userId, String(target)],
        );
        check(
          rows.length <= 1 &&
            !rows.some(({ status }) => status === "failed" || status === "skipped"),
        );
        return rows[0]?.status === "succeeded" && rows[0];
      },
      { timeout: 180_000 },
    );
    const {
      rows: [totals],
    } = await db.query(
      `select count(*)::integer as contracts,
      count(*) filter (where coverage = 12)::integer as fully_billed, sum(coverage)::integer as invoices from (
        select c.id, count(i.id) as coverage from public.contracts c
        left join public.invoices i on i.company_id = c.company_id and i.contract_id = c.id and i.period_year = $2
        where c.company_id = $1 group by c.id
      ) amounts`,
      [beta.companyId, target],
    );
    check(
      totals.contracts === contractCount &&
        totals.fully_billed === contractCount &&
        totals.invoices === contractCount * 12,
    );
    const {
      rows: [notice],
    } = await db.query(
      `select level, body from public.user_notices
      where company_id = $1 and user_id = $2 and job_request_id = $3 and kind = 'invoices.generate'`,
      [beta.companyId, beta.userId, job.id],
    );
    check(
      notice?.level === "success" &&
        notice.body.created === totals.invoices &&
        notice.body.skipped === 0 &&
        notice.body.failed === 0,
    );
    await betaPage.reload({ waitUntil: "domcontentloaded" });
    await betaPage.getByRole("button", { name: "Unread notices", exact: true }).click();
    const item = betaPage
      .getByRole("menuitem")
      .filter({ hasText: "The year's invoices were generated" });
    await item
      .getByText(`Created ${totals.invoices} · Skipped 0 · Failed 0`, { exact: true })
      .waitFor();
    check(elapsed !== undefined && elapsed < 2000);
    console.log(
      `P3 SC-004 contracts=${totals.contracts} created=${totals.invoices} skipped=0 failed=0 confirmation_ms=${Math.round(elapsed)}`,
    );
  });
}

/** يرصد استدعاء PostgREST الذي يكتب العقود فعلًا من اتصال منفصل دون تعليق الاستيراد. */
async function observeImportWrite(db, company, jobId, batch) {
  const { rows } = await db.query(
    `select j.status, a.pid, a.backend_xid::text as xid, exists (
        select 1 from public.contracts c where c.company_id = j.company_id and starts_with(c.code, $3)
      ) as rows_visible
      from public.job_requests j
      left join pg_stat_activity a on j.status = 'running'
        and a.datname = current_database() and a.usename = 'authenticator'
        and a.state = 'active' and a.backend_xid is not null
        and strpos(a.query, 'bulk_import_phase6') > 0
        and exists (
          select 1 from pg_locks l where l.pid = a.pid and l.locktype = 'relation'
            and l.relation = 'public.contracts'::regclass and l.mode = 'RowExclusiveLock' and l.granted
        )
      where j.company_id = $1 and j.id = $2`,
    [company.companyId, jobId, batch.prefix],
  );
  check(rows.length === 1);
  const [row] = rows;
  check(!row.rows_visible && !["succeeded", "failed", "skipped"].includes(row.status));
  return row.xid ? row : null;
}

/** يجمع تشخيص SQL حول السيناريو دون أن يحوّل فشله إلى نجاح. */
export async function proveFairness(scenario) {
  const { db, fixtures, step } = scenario;
  let timeoutReady = false;
  await step("SC-006_TIMEOUT_SETUP", async () => {
    await installImportTimeout(db, fixtures);
    timeoutReady = true;
  });
  if (!timeoutReady) return;
  const finishProfile = await beginImportSqlProfile(db);
  try {
    await runFairness(scenario);
  } finally {
    await finishProfile();
  }
}

/** يتحقق من حجز الإشعار أثناء معاملة الاستيراد ثم يقيس التسليم ويعدّ العقود بصورة مستقلة. */
async function runFairness({ db, fixtures, fake, worker, step }) {
  const { alpha, beta, batch, fairnessEmail, fairnessNotice } = fixtures;
  let job;
  let importWrite;
  let trigger;
  let overlappedWrite;
  let elapsed;
  let persisted;
  await step("SC-006_IMPORT_ENQUEUE", async () => {
    job = await enqueueForCompany(
      db,
      alpha,
      "import.run",
      { uploadId: batch.id },
      `import.run:${batch.id}`,
    );
    check(job?.id);
  });
  if (!job?.id) return;

  await step("SC-006_IMPORT_ACTIVE", async () => {
    importWrite = await poll(
      async () => {
        worker.checkRunning();
        return observeImportWrite(db, alpha, job.id, batch);
      },
      { timeout: 30_000, interval: 10 },
    );
  });
  if (importWrite) {
    await step("SC-006_NOTIFICATION_ENQUEUE", async () => {
      trigger = await enqueueForCompany(
        db,
        beta,
        "notification.dispatch",
        { notificationId: fairnessNotice.id },
        `notification.dispatch:${fairnessNotice.id}`,
      );
      check(trigger?.id);
    });
    if (trigger?.id) {
      await step("SC-006_OVERLAP", async () => {
        // حجز الإشعار تم تثبيته؛ يجب ألا تكون عقود الدفعة مرئية الآن وأن تظل معاملة الإدخال نفسها نشطة.
        const after = await observeImportWrite(db, alpha, job.id, batch);
        check(after?.pid === importWrite.pid && after?.xid === importWrite.xid);
        overlappedWrite = after;
      });
      await step("SC-006_DELIVERY", async () => {
        const deadline = trigger.triggered_at.getTime() + 60_000;
        const notice = await poll(
          async () => {
            worker.checkRunning();
            const {
              rows: [row],
            } = await db.query(
              `select channel, state, sent_at, provider_message_id
              from public.notifications where company_id = $1 and id = $2`,
              [beta.companyId, fairnessNotice.id],
            );
            check(!["failed", "needs_review", "skipped", "cancelled"].includes(row?.state));
            return row?.state === "sent" && row;
          },
          { timeout: Math.max(0, deadline - Date.now()), interval: 40 },
        );
        const [delivery] = proveDelivery(notice, fake.events, fairnessEmail, "email", 10_000);
        const deliveryMs = notice.sent_at.getTime() - trigger.triggered_at.getTime();
        check(
          delivery.startedAt >= trigger.triggered_at.getTime() &&
            deliveryMs >= 0 &&
            deliveryMs < 60_000,
        );
        elapsed = deliveryMs;
      });
    }
  }

  await step("SC-006_IMPORT_RESULT", async () => {
    const imported = await poll(
      async () => {
        worker.checkRunning();
        const {
          rows: [row],
        } = await db.query(
          `select status, result,
            attempts > 1 and last_error = ('import batch ' || $3::uuid::text || ' not found or already claimed')
              as retry_lost_batch
          from public.job_requests where company_id = $1 and id = $2`,
          [alpha.companyId, job.id, batch.id],
        );
        return ["succeeded", "failed", "skipped"].includes(row?.status) && row;
      },
      { timeout: 180_000 },
    );
    const {
      rows: [counts],
    } = await db.query(
      `select count(*)::integer as count,
        count(*) filter (where xmin::text = $3)::integer as observed_xid_count
        from public.contracts where company_id = $1 and starts_with(code, $2)`,
      [alpha.companyId, batch.prefix, overlappedWrite?.xid ?? null],
    );
    if (imported.status !== "succeeded") {
      if (imported.retry_lost_batch) console.error("P3 FAIL SC-006_IMPORT_RETRY_LOST_BATCH");
      console.error(
        counts.count === 0
          ? "P3 FAIL SC-006_IMPORT_NO_COMMIT"
          : "P3 FAIL SC-006_IMPORT_ROWS_COMMITTED",
      );
      check(false);
    }
    if (counts.count !== importCount) {
      console.error("P3 FAIL SC-006_IMPORT_ROW_COUNT");
      check(false);
    }
    if (
      imported.result?.inserted !== importCount ||
      imported.result.errors?.length !== 0 ||
      imported.result.failed !== 0 ||
      imported.result.limit !== null
    ) {
      console.error("P3 FAIL SC-006_IMPORT_RESULT_COUNTS");
      check(false);
    }
    persisted = counts;
  });

  if (overlappedWrite && persisted) {
    await step("SC-006_OVERLAP_ATTRIBUTION", async () => {
      // يربط xmin العقود المثبّتة بمعاملة PostgREST التي رُصدت، لا بمجرد طلب استيراد متزامن.
      check(persisted.observed_xid_count === importCount);
      if (elapsed !== undefined) {
        console.log(
          `P3 SC-006 batches=1 imported=${persisted.count} notification_enqueued_during_import=1 delivery_ms=${elapsed} import_timeout_ms=${importTimeoutMs} beta_timeout_unchanged=1`,
        );
      }
    });
  }
}
