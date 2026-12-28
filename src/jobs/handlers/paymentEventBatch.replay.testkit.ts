import { expect, vi } from "vitest";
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
  type FakeRow,
} from "./idempotency.testkit";
import { createNotificationDispatchHandler } from "./notification";

vi.mock("@tanstack/react-start", async () =>
  (await import("@/fns/dispatchNotification.testkit")).tanstackStartModule(),
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/company/companyClient.server", async () =>
  (await import("./idempotency.testkit")).companyClientModule(),
);

/** يستبدل Chromium بمرفق اصطناعي يحمل معرّف الدفعة حتى تُنسب طلبات المزوّد إلى الدفعات. */
vi.mock("@/lib/paymentReceiptPdf", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/paymentReceiptPdf")>();
  const { storeObject } = await import("./idempotency.testkit");
  return {
    ...original,
    renderPaymentReceiptPdfs: async ({
      payments,
    }: Parameters<typeof original.renderPaymentReceiptPdfs>[0]) =>
      payments.map(({ id, company_id }) => {
        const bucket = "report-documents";
        const displayName = `${id}.pdf`;
        const path = `companies/${company_id ?? COMPANY_ID}/payment-receipts/${displayName}`;
        storeObject(bucket, path);
        return { bucket, path, displayName, paymentId: id };
      }),
  };
});

/** يعرّف الحد الأدنى من صفوف الدفع والمهمة التي يمررها اتصال القراءة بعد الالتزام. */
export type ReplayPayment = FakeRow & { id: string; company_id: string; tenant_id: string };
export type ReplayEvent = { id: string; company_id: string; payload: unknown };

/** يعيد المعالجة بنفس معرّف المهمة والحمولة، ولا يتصل بمزوّد فعلي حتى عند الفشل. */
export async function replayPaymentEvents(
  payments: ReplayPayment[],
  events: ReplayEvent[],
  retryIds: ReadonlySet<string>,
) {
  resetDispatchFixtures();
  try {
    resetDatabase();
    return await replay(payments, events, retryIds);
  } finally {
    restoreDispatchFixtures();
  }
}

/** يسجّل كل قبول لدى المزوّد الوهمي مقابل معرّف دفع مرتبط بمهمة مرئية للمعالج. */
async function replay(
  payments: ReplayPayment[],
  events: ReplayEvent[],
  retryIds: ReadonlySet<string>,
) {
  const { company_id: companyId, tenant_id: renterId } = payments[0];
  rowsOf("companies")[0].id = companyId;
  rowsOf("provider_configs")[0].company_id = companyId;
  rowsOf("tenants")[0].id = renterId;
  rowsOf("payments").splice(0, 1, ...payments);
  const jobs = events.map(({ id, company_id, payload }) => ({
    jobRequestId: id,
    companyId: company_id,
    payload: JOB_CATALOG["payment.succeeded"].payload.parse(payload),
  }));
  expect(new Set(jobs.map(({ jobRequestId }) => jobRequestId)).size).toBe(payments.length);
  expect(jobs.map(({ payload }) => payload.paymentId)).toEqual(payments.map(({ id }) => id));
  const eventIdsByPayment = new Map(
    jobs.map(({ jobRequestId, payload }) => [payload.paymentId, jobRequestId]),
  );
  const paymentIds = payments.map(({ id }) => id);
  const providerAttempts = new Map<string, number>();
  const providerAccepted: Array<{ paymentId: string; eventId: string | undefined }> = [];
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
    providerAccepted.push({ paymentId, eventId: eventIdsByPayment.get(paymentId) });
    return new Response(JSON.stringify({ id: `accepted-${paymentId}` }), { status: 200 });
  });

  await seedRow("cron_jobs", {
    key: PAYMENT_SUCCEEDED_WORKFLOW,
    is_active: true,
    recipient_targets: ["company"],
  });
  for (const job of jobs) {
    await eventHandlers["payment.succeeded"]({ ...job, attempt: 1 });
    await eventHandlers["payment.succeeded"]({ ...job, attempt: 2 });
  }

  const receiptRequests = enqueuedJobCalls().filter((call) => call._kind === "payment.receipt");
  const receipts = receiptRequests.map((call) =>
    JOB_CATALOG["payment.receipt"].payload.parse(call._payload),
  );
  expect(receipts.map(({ paymentId }) => paymentId)).toEqual(paymentIds.flatMap((id) => [id, id]));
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
      companyId,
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
    paymentIds.map((paymentId) => ({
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
    const needsRetry = retryIds.has(paymentIds[index]);
    const job = { jobRequestId: payload.notificationId, companyId, payload };
    const first = await dispatch({ ...job, attempt: 1 });
    expect(first).toMatchObject({ state: needsRetry ? "failed" : "sent" });
    if (needsRetry) {
      await expect(dispatch({ ...job, attempt: 2 })).resolves.toMatchObject({ state: "sent" });
    }
    await expect(dispatch({ ...job, attempt: needsRetry ? 3 : 2 })).resolves.toMatchObject({
      state: "sent",
    });
  }

  expect(globalThis.fetch).toHaveBeenCalledTimes(payments.length + retryIds.size);
  expect(providerAccepted).toEqual(
    jobs.map(({ jobRequestId, payload }) => ({
      paymentId: payload.paymentId,
      eventId: jobRequestId,
    })),
  );
  expect(providerAttempts).toEqual(new Map(paymentIds.map((id) => [id, retryIds.has(id) ? 2 : 1])));
  expect(
    rowsOf("notifications").map(({ state, provider_message_id }) => ({
      state,
      provider_message_id,
    })),
  ).toEqual(
    paymentIds.map((paymentId) => ({
      state: "sent",
      provider_message_id: `accepted-${paymentId}`,
    })),
  );
  return {
    retained: payments.length,
    retried: retryIds.size,
    notifications: notifications.length,
    accepted: providerAccepted.length,
    stubRequests: vi.mocked(globalThis.fetch).mock.calls.length,
  };
}
