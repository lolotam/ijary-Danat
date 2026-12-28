import { afterEach, expect, test, vi } from "vitest";

import { paymentEventBatch } from "@/db/outbox/paymentEventBatch.fixture";
import { resetDispatchFixtures, restoreDispatchFixtures } from "@/fns/dispatchNotification.testkit";
import { JOB_CATALOG, PAYMENT_SUCCEEDED_WORKFLOW } from "@/jobs/catalog";

import { createPaymentReceiptHandler } from "./documentsPayment";
import { eventHandlers } from "./events";
import { seedRow } from "./events.testkit";
import {
  COMPANY_ID,
  enqueuedJobCalls,
  resetDatabase,
  rowsOf,
  TENANT_ID,
} from "./idempotency.testkit";
import { createNotificationDispatchHandler } from "./notification";

vi.mock("@tanstack/react-start", async () =>
  (await import("@/fns/dispatchNotification.testkit")).tanstackStartModule(),
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/company/companyClient.server", async () =>
  (await import("./idempotency.testkit")).companyClientModule(),
);
vi.mock("@/company/requestCompany.server", async () =>
  (await import("./idempotency.testkit")).requestCompanyModule(),
);

/** يستبدل Chromium بمرفق اصطناعي يحمل معرّف الدفعة حتى تُنسب طلبات المزوّد إلى الدفعات. */
vi.mock("@/lib/paymentReceiptPdf", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/paymentReceiptPdf")>();
  const { storeObject } = await import("./idempotency.testkit");
  return {
    ...original,
    renderPaymentReceiptPdfs: async ({ payments }: { payments: { id: string }[] }) =>
      payments.map(({ id }) => {
        const bucket = "report-documents";
        const displayName = `${id}.pdf`;
        const path = `companies/${COMPANY_ID}/payment-receipts/${displayName}`;
        storeObject(bucket, path);
        return { bucket, path, displayName, paymentId: id };
      }),
  };
});

afterEach(restoreDispatchFixtures);

test("SC-005: replayed payment and delivery jobs produce one accepted email per retained payment", async () => {
  resetDispatchFixtures();
  resetDatabase();
  const kept = paymentEventBatch.filter(({ undo }) => !undo);
  const retryIds = new Set(kept.filter(({ retry }) => retry).map(({ paymentId }) => paymentId));
  const providerAttempts = new Map<string, number>();
  const providerAccepted: string[] = [];
  vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
    expect(url).toBe("https://api.resend.com/emails");
    const request = JSON.parse(String(init?.body)) as {
      to: string[];
      attachments: Array<{ filename: string }>;
    };
    expect(request.to).toEqual(["company@example.test"]);
    expect(request.attachments).toHaveLength(1);
    const paymentId = request.attachments[0].filename.replace(/\.pdf$/, "");
    const attempt = (providerAttempts.get(paymentId) ?? 0) + 1;
    providerAttempts.set(paymentId, attempt);
    if (retryIds.has(paymentId) && attempt === 1) {
      return new Response(JSON.stringify({ message: "synthetic refusal" }), { status: 500 });
    }
    providerAccepted.push(paymentId);
    return new Response(JSON.stringify({ id: `accepted-${paymentId}` }), { status: 200 });
  });

  await seedRow("cron_jobs", {
    key: PAYMENT_SUCCEEDED_WORKFLOW,
    is_active: true,
    recipient_targets: ["company"],
  });
  for (const { paymentId } of kept) {
    await seedRow("payments", {
      id: paymentId,
      company_id: COMPANY_ID,
      tenant_id: TENANT_ID,
      status: "confirmed",
      amount: 2,
      currency: "KWD",
      method: "cash",
      code: `SC005-${paymentId}`,
      payment_date: "2026-01-01",
    });
    const event = { jobRequestId: paymentId, companyId: COMPANY_ID, payload: { paymentId } };
    await eventHandlers["payment.succeeded"]({ ...event, attempt: 1 });
    await eventHandlers["payment.succeeded"]({ ...event, attempt: 2 });
  }

  const receiptRequests = enqueuedJobCalls().filter((call) => call._kind === "payment.receipt");
  const receipts = receiptRequests.map((call) =>
    JOB_CATALOG["payment.receipt"].payload.parse(call._payload),
  );
  expect(receipts.map(({ paymentId }) => paymentId)).toEqual(
    kept.flatMap(({ paymentId }) => [paymentId, paymentId]),
  );
  expect(receiptRequests.map((call) => call._dedupe_key)).toEqual(
    receipts.map(({ paymentId }) => `payment.receipt:${paymentId}`),
  );

  const deliverReceipt = createPaymentReceiptHandler();
  const receiptAttempts = new Map<string, number>();
  for (const payload of receipts) {
    // نمرّر الطلبين إلى المعالج بدل محاكاة إزالة التكرار في قاعدة البيانات الوهمية.
    const attempt = (receiptAttempts.get(payload.paymentId) ?? 0) + 1;
    receiptAttempts.set(payload.paymentId, attempt);
    await deliverReceipt({
      jobRequestId: payload.paymentId,
      companyId: COMPANY_ID,
      payload,
      attempt,
    });
  }

  const notifications = rowsOf("notifications");
  expect(
    notifications.map(({ payload, type, channel }) => ({
      paymentIds: (payload as { payment_ids: string[] }).payment_ids,
      type,
      channel,
    })),
  ).toEqual(
    kept.map(({ paymentId }) => ({
      paymentIds: [paymentId],
      type: "payment_admin_alert",
      channel: "email",
    })),
  );

  const dispatchJobs = enqueuedJobCalls()
    .filter((call) => call._kind === "notification.dispatch")
    .map((call) => JOB_CATALOG["notification.dispatch"].payload.parse(call._payload));
  expect(dispatchJobs.map(({ notificationId }) => notificationId)).toEqual(
    notifications.map(({ id }) => id),
  );

  const dispatch = createNotificationDispatchHandler({ pace: async () => {} });
  for (const [index, payload] of dispatchJobs.entries()) {
    const needsRetry = kept[index].retry;
    const job = { jobRequestId: payload.notificationId, companyId: COMPANY_ID, payload };
    const first = await dispatch({ ...job, attempt: 1 });
    expect(first).toMatchObject({ state: needsRetry ? "failed" : "sent" });
    if (needsRetry) {
      await expect(dispatch({ ...job, attempt: 2 })).resolves.toMatchObject({ state: "sent" });
    }
    await expect(dispatch({ ...job, attempt: needsRetry ? 3 : 2 })).resolves.toMatchObject({
      state: "sent",
    });
  }

  expect(globalThis.fetch).toHaveBeenCalledTimes(kept.length + retryIds.size);
  expect(providerAccepted).toEqual(kept.map(({ paymentId }) => paymentId));
  expect(providerAttempts).toEqual(
    new Map(kept.map(({ paymentId, retry }) => [paymentId, retry ? 2 : 1])),
  );
  expect(
    rowsOf("notifications").map(({ state, provider_message_id }) => ({
      state,
      provider_message_id,
    })),
  ).toEqual(
    kept.map(({ paymentId }) => ({ state: "sent", provider_message_id: `accepted-${paymentId}` })),
  );
  console.info("SC-005 handler", {
    retained: kept.length,
    retried: retryIds.size,
    notifications: notifications.length,
    accepted: providerAccepted.length,
    stubRequests: vi.mocked(globalThis.fetch).mock.calls.length,
  });
}, 30_000);
