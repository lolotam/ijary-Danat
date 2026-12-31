import { randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { paymentEventBatch } from "@/db/outbox/paymentEventBatch.fixture";

import { replayPaymentEvents } from "./paymentEventBatch.replay.testkit";

test("SC-005: replay harness accepts one email per payment without PostgreSQL", async () => {
  const companyId = randomUUID();
  const renterId = randomUUID();
  const kept = paymentEventBatch.filter(({ undo }) => !undo);
  const payments = kept.map(({ paymentId }) => ({
    id: paymentId,
    company_id: companyId,
    tenant_id: renterId,
    status: "confirmed",
    amount: 2,
    currency: "KWD",
    method: "cash",
    code: `SC005-${paymentId}`,
    payment_date: "2026-01-01",
    reference: null,
  }));
  const events = kept.map(({ paymentId }) => ({
    id: randomUUID(),
    company_id: companyId,
    payload: { paymentId },
  }));
  const retryIds = new Set(kept.filter(({ retry }) => retry).map(({ paymentId }) => paymentId));

  const summary = await replayPaymentEvents(payments, events, retryIds);

  expect(summary).toEqual({
    retained: 900,
    retried: 100,
    notifications: 900,
    accepted: 900,
    stubRequests: 1000,
  });
}, 30_000);
