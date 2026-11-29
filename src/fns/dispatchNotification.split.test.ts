import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hiddenKeys: new Set<string>(),
}));

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockImplementation(async () => new Set(mocks.hiddenKeys)),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

vi.mock("@tanstack/react-start", async () =>
  (await import("./dispatchNotification.testkit")).tanstackStartModule(),
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/company/requestCompany.server", async () =>
  (await import("./dispatchNotification.testkit")).requestCompanyModule(),
);
vi.mock("@/company/companyClient.server", async () =>
  (await import("./dispatchNotification.testkit")).companyClientModule(),
);

import { companyClient } from "@/company/companyClient.server";
import { EMAIL_SKIP, WHATSAPP_SKIP } from "@/lib/whatsappSkipReasons";

import { dispatchNotificationRecord } from "./dispatchNotification.server";
import {
  CLOUD,
  db,
  notification,
  requestedUrls,
  RESEND,
  resetDispatchFixtures,
  restoreDispatchFixtures,
  TEST_COMPANY,
} from "./dispatchNotification.testkit";

/** يهيّئ استجابة دالة حصة واتساب في قاعدة البيانات الوهمية. */
function mockQuota(allowed: boolean) {
  const rpc = vi.mocked(companyClient(TEST_COMPANY.id).rpc);
  rpc.mockImplementation((fn: string) => {
    if (fn === "consume_whatsapp_quota")
      return Promise.resolve({ data: allowed, error: null }) as any;
    return Promise.resolve({ data: null, error: null }) as any;
  });
}

/** يبني صف إشعار مزدوج القنوات كامل الحقول لاختبارات فصل القناة المتوقّفة. */
function bothNotification(overrides: Record<string, unknown> = {}) {
  return notification({
    channel: "both",
    company_id: TEST_COMPANY.id,
    contract_id: "c-1",
    created_at: "2026-11-28T10:00:00.000Z",
    delivery_key: "receipt:p-1:both",
    invoice_id: "inv-1",
    recipient_address: "tenant@example.com",
    report_schedule_id: null,
    scheduled_at: "2026-11-28T10:00:00.000Z",
    ...overrides,
  });
}

/** فصل القناة المتوقّفة (`integration_hidden`) من إشعار مزدوج القنوات إلى صف منفرد. */
describe("dispatchNotificationRecord — paused leg split", () => {
  beforeEach(() => {
    resetDispatchFixtures();
    mocks.hiddenKeys = new Set();
    mockQuota(true);
    db.companyEmailOption = "resend";
    db.providers = [RESEND, CLOUD];
  });

  afterEach(() => {
    restoreDispatchFixtures();
    vi.clearAllMocks();
  });

  it("splits paused email into a child row when WhatsApp sends on a both notification", async () => {
    mocks.hiddenKeys = new Set(["email_resend"]);
    db.notification = bothNotification();
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.split-1" }] }), { status: 200 }),
    );

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(requestedUrls()).toEqual(["https://graph.facebook.com/v23.0/999/messages"]);
    expect(result.state).toBe("sent");
    expect(result.channel).toBe("whatsapp");
    expect(result.provider).toBe("whatsapp_cloud_api");
    expect(result.provider_message_id).toBe("wamid.split-1");
    expect(result.failure_reason).toBeNull();
    expect(db.update).toMatchObject({ channel: "whatsapp", state: "sent" });

    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      channel: "email",
      company_id: TEST_COMPANY.id,
      type: "receipt",
      audience: "tenant",
      locale: "ar",
      tenant_id: "t-1",
      contract_id: "c-1",
      invoice_id: "inv-1",
      recipient_address: "tenant@example.com",
      subject: "Receipt",
      body: "Payment received.",
      scheduled_at: "2026-11-28T10:00:00.000Z",
      created_at: "2026-11-28T10:00:00.000Z",
      state: "skipped",
      skip_reason: "integration_hidden",
      failure_reason: EMAIL_SKIP.integrationHidden,
      retry_count: 0,
      delivery_key: null,
      payload: {
        tenant_name: "أحمد",
        split_from_notification_id: "n-1",
      },
    });
  });

  it("keeps WhatsApp's own skip_reason on parent and splits paused email into a child row", async () => {
    mocks.hiddenKeys = new Set(["email_resend"]);
    mockQuota(false);
    db.notification = bothNotification();

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result.state).toBe("skipped");
    expect(result.channel).toBe("whatsapp");
    expect(result.skip_reason).toBe("limit_reached");
    expect(result.failure_reason).toBeTruthy();
    expect(result.failure_reason).not.toContain("INTEGRATION_HIDDEN");
    expect(db.update).toMatchObject({ channel: "whatsapp", state: "skipped" });

    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      channel: "email",
      state: "skipped",
      skip_reason: "integration_hidden",
      failure_reason: EMAIL_SKIP.integrationHidden,
      delivery_key: null,
      payload: {
        tenant_name: "أحمد",
        split_from_notification_id: "n-1",
      },
    });
  });

  it("splits paused WhatsApp into a child row when email sends on a both notification", async () => {
    mocks.hiddenKeys = new Set(["whatsapp_cloud_api"]);
    db.notification = bothNotification();
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ id: "resend-split-1" }), { status: 200 }),
    );

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(requestedUrls()).toEqual(["https://api.resend.com/emails"]);
    expect(result.state).toBe("sent");
    expect(result.channel).toBe("email");
    expect(result.provider).toBe("resend");
    expect(result.provider_message_id).toBe("resend-split-1");
    expect(result.failure_reason).toBeNull();
    expect(db.update).toMatchObject({ channel: "email", state: "sent" });

    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      channel: "whatsapp",
      state: "skipped",
      skip_reason: "integration_hidden",
      failure_reason: WHATSAPP_SKIP.integrationHidden,
      delivery_key: null,
      payload: {
        tenant_name: "أحمد",
        split_from_notification_id: "n-1",
      },
    });
  });

  it("keeps parent skipped with integration_hidden and inserts no child when both legs are hidden", async () => {
    mocks.hiddenKeys = new Set(["email_resend", "whatsapp_cloud_api"]);
    db.notification = bothNotification();

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(db.inserts).toHaveLength(0);
    expect(result.state).toBe("skipped");
    expect(result.skip_reason).toBe("integration_hidden");
  });

  it("dispatches a re-queued child row using only its single channel provider", async () => {
    db.notification = bothNotification({
      id: "n-child-1",
      channel: "email",
      delivery_key: null,
      payload: { tenant_name: "أحمد", split_from_notification_id: "n-1" },
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ id: "resend-resumed-1" }), { status: 200 }),
    );

    const result = await dispatchNotificationRecord("n-child-1", { companyId: TEST_COMPANY.id });

    expect(requestedUrls()).toEqual(["https://api.resend.com/emails"]);
    expect(result.state).toBe("sent");
    expect(result.provider).toBe("resend");
    expect(db.inserts).toHaveLength(0);
  });

  it("throws loudly and does not mark parent sent when inserting the paused-leg child fails", async () => {
    mocks.hiddenKeys = new Set(["email_resend"]);
    db.notification = bothNotification();
    db.insertError = "child insert failed";
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.split-err" }] }), { status: 200 }),
    );

    await expect(dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id })).rejects.toThrow(
      "child insert failed",
    );

    expect(db.update).toMatchObject({
      state: "failed",
      failure_reason: "child insert failed",
    });
  });

  it("splits paused email into a child row and narrows parent to whatsapp when WhatsApp throws", async () => {
    mocks.hiddenKeys = new Set(["email_resend"]);
    db.notification = bothNotification();
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error("WhatsApp gateway timeout"));

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(requestedUrls()).toEqual(["https://graph.facebook.com/v23.0/999/messages"]);
    expect(result.state).toBe("failed");
    expect(result.channel).toBe("whatsapp");
    expect(result.failure_reason).toContain("WhatsApp gateway timeout");
    expect(db.update).toMatchObject({
      channel: "whatsapp",
      state: "failed",
    });

    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      channel: "email",
      state: "skipped",
      skip_reason: "integration_hidden",
      failure_reason: EMAIL_SKIP.integrationHidden,
      delivery_key: null,
      payload: {
        tenant_name: "أحمد",
        split_from_notification_id: "n-1",
      },
    });
  });

  it("re-dispatches a failed split parent as whatsapp only and inserts no new child", async () => {
    mocks.hiddenKeys = new Set(["email_resend"]);
    db.notification = bothNotification({
      channel: "whatsapp",
      state: "failed",
      retry_count: 1,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.retry-1" }] }), { status: 200 }),
    );

    const result = await dispatchNotificationRecord("n-1", { companyId: TEST_COMPANY.id });

    expect(requestedUrls()).toEqual(["https://graph.facebook.com/v23.0/999/messages"]);
    expect(db.inserts).toHaveLength(0);
    expect(result.state).toBe("sent");
    expect(result.channel).toBe("whatsapp");
    expect(result.provider).toBe("whatsapp_cloud_api");
    expect(result.provider_message_id).toBe("wamid.retry-1");
  });
});
