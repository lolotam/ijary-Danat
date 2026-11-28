import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeByteaHex } from "@/gateways/connectionStore.server";
import { encryptSecret } from "@/lib/secrets.server";

/**
 * اختبارات توجيه ويب هوك Resend وعزل الشركات وتدوير الأسرار (A-T7 و D14).
 *
 * Covers:
 *   - platform route attributing platform-option deliveries via RPC;
 *   - company route verifying current and previous `webhook_secret` versions
 *     even when `is_enabled` is false;
 *   - company B's webhook event never touching company A's notification row;
 *   - permanent bounces moving to `needs_review`, never `failed`.
 */

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const PLATFORM_LOOKUP_ID = "00000000-0000-0000-0000-000000000000";

const { store } = vi.hoisted(() => ({
  store: {
    providerConfigs: [] as Record<string, unknown>[],
    secrets: [] as Record<string, unknown>[],
    notifications: [] as Record<string, unknown>[],
    webhookEvents: [] as Record<string, unknown>[],
    nextEventId: 1,
  },
}));

vi.mock("@/company/companyClient.server", () => {
  function builder(companyId: string, table: string) {
    const filters: Array<
      | { kind: "eq"; column: string; value: unknown }
      | { kind: "in"; column: string; values: unknown[] }
      | { kind: "like"; column: string; pattern: string }
    > = [];
    let op: "select" | "insert" | "update" = "select";
    let payload: Record<string, unknown> = {};
    let wantsOne = false;

    function allRows(): Record<string, unknown>[] {
      const source =
        table === "provider_configs"
          ? store.providerConfigs
          : table === "company_secrets"
            ? store.secrets
            : table === "notifications"
              ? store.notifications
              : table === "email_webhook_events"
                ? store.webhookEvents
                : [];
      // Simulates RLS: company_service sees only rows for its companyId.
      return source.filter((r) => r.company_id === companyId);
    }

    function matches(row: Record<string, unknown>) {
      return filters.every((f) => {
        if (f.kind === "eq") return row[f.column] === f.value;
        if (f.kind === "in") return f.values.includes(row[f.column]);
        const literal = f.pattern.replace(/^%|%$/g, "").replace(/\\([\\%_])/g, "$1");
        return String(row[f.column] ?? "").includes(literal);
      });
    }

    function execute() {
      if (op === "insert") {
        const rows = table === "email_webhook_events" ? store.webhookEvents : [];
        const dup = rows.some(
          (r) =>
            r.company_id === companyId &&
            r.provider === payload.provider &&
            r.provider_event_id != null &&
            r.provider_event_id === payload.provider_event_id,
        );
        if (dup) return { data: null, error: { code: "23505", message: "duplicate key" } };
        const row = { ...payload, id: `evt-${store.nextEventId++}` };
        rows.push(row);
        return { data: row, error: null };
      }

      const matched = allRows().filter(matches);
      if (op === "update") {
        for (const r of matched) Object.assign(r, payload);
        return { data: wantsOne ? (matched[0] ?? null) : matched, error: null };
      }
      return { data: wantsOne ? (matched[0] ?? null) : matched, error: null };
    }

    const chain: Record<string, unknown> = {
      select: () => chain,
      limit: () => chain,
      insert: (row: Record<string, unknown>) => {
        op = "insert";
        payload = row;
        return chain;
      },
      update: (row: Record<string, unknown>) => {
        op = "update";
        payload = row;
        return chain;
      },
      eq: (column: string, value: unknown) => {
        filters.push({ kind: "eq", column, value });
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push({ kind: "in", column, values });
        return chain;
      },
      like: (column: string, pattern: string) => {
        filters.push({ kind: "like", column, pattern });
        return chain;
      },
      single: () => {
        wantsOne = true;
        return chain;
      },
      maybeSingle: () => {
        wantsOne = true;
        return chain;
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(execute()).then(resolve, reject),
    };
    return chain;
  }

  return {
    companyClient: (companyId: string) => ({
      from: (table: string) => builder(companyId, table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        if (name === "platform_email_notification_owner" && companyId === PLATFORM_LOOKUP_ID) {
          const match = store.notifications.find((n) =>
            String(n.provider_message_id ?? "")
              .split(",")
              .some((id) => id.trim() === args.p_message_id),
          );
          return {
            data: match ? [{ company_id: match.company_id, notification_id: match.id }] : [],
            error: null,
          };
        }
        return { data: [], error: null };
      },
    }),
  };
});

const { handleCompanyResendWebhook } =
  await import("@/routes/api/public/webhooks/resend.$companyId");
const { handlePlatformResendWebhook } =
  await import("@/routes/api/public/webhooks/resend-platform");

const MASTER_KEY = randomBytes(32).toString("base64");
const PLATFORM_SECRET = `whsec_${randomBytes(24).toString("base64")}`;
const SECRET_A_V1 = `whsec_${randomBytes(24).toString("base64")}`;
const SECRET_A_V2 = `whsec_${randomBytes(24).toString("base64")}`;
const SECRET_B_V1 = `whsec_${randomBytes(24).toString("base64")}`;

function seedSecret(companyId: string, ownerId: string, secret: string, version: number) {
  const enc = encryptSecret(secret);
  store.secrets.push({
    company_id: companyId,
    owner_kind: "email",
    owner_id: ownerId,
    name: "webhook_secret",
    version,
    ciphertext: encodeByteaHex(enc.ciphertext),
    iv: encodeByteaHex(enc.iv),
    auth_tag: encodeByteaHex(enc.authTag),
    key_version: enc.keyVersion,
    last4: secret.slice(-4),
  });
}

function signedWebhookRequest(url: string, secret: string, emailId: string, svixId: string) {
  const body = JSON.stringify({
    type: "email.bounced",
    created_at: new Date().toISOString(),
    data: {
      email_id: emailId,
      bounce: { type: "Permanent", message: "Mailbox does not exist" },
    },
  });
  const ts = Math.floor(Date.now() / 1000).toString();
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${svixId}.${ts}.${body}`).digest("base64");

  return new Request(url, {
    method: "POST",
    headers: {
      "svix-id": svixId,
      "svix-timestamp": ts,
      "svix-signature": `v1,${sig}`,
    },
    body,
  });
}

describe("Resend webhook routing & D14 secret rotation", () => {
  beforeEach(() => {
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", MASTER_KEY);
    vi.stubEnv("PLATFORM_RESEND_WEBHOOK_SECRET", PLATFORM_SECRET);
    store.providerConfigs = [];
    store.secrets = [];
    store.notifications = [];
    store.webhookEvents = [];
    store.nextEventId = 1;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("platform route attributes a platform-option bounce to its company and sets needs_review", async () => {
    store.notifications.push({
      id: "notif-plat-1",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_plat_123",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      "https://ijary.app/api/public/webhooks/resend-platform",
      PLATFORM_SECRET,
      "em_plat_123",
      "svix_plat_1",
    );
    const res = await handlePlatformResendWebhook(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, applied: true });
    expect(store.notifications[0].state).toBe("needs_review");
    expect(store.notifications[0].state).not.toBe("failed");
  });

  it("company route verifies with current secret even when provider row is disabled (D14)", async () => {
    store.providerConfigs.push({
      id: "pc-a",
      company_id: COMPANY_A,
      provider: "resend",
      is_enabled: false,
      secrets_version: 2,
    });
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V1, 1);
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V2, 2);
    store.notifications.push({
      id: "notif-a-1",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_a_curr",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      `https://ijary.app/api/public/webhooks/resend/${COMPANY_A}`,
      SECRET_A_V2,
      "em_a_curr",
      "svix_a_2",
    );
    const res = await handleCompanyResendWebhook(req, COMPANY_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, applied: true });
    expect(store.notifications[0].state).toBe("needs_review");
  });

  it("company route still verifies against the previous webhook_secret version (D14)", async () => {
    store.providerConfigs.push({
      id: "pc-a",
      company_id: COMPANY_A,
      provider: "resend",
      is_enabled: true,
      secrets_version: 2,
      // The save that put V2 in place recorded V1 as the previous key.
      webhook_previous_secret_version: 1,
      webhook_secret_rotated_at: new Date().toISOString(),
    });
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V1, 1);
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V2, 2);
    store.notifications.push({
      id: "notif-a-prev",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_a_prev",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      `https://ijary.app/api/public/webhooks/resend/${COMPANY_A}`,
      SECRET_A_V1,
      "em_a_prev",
      "svix_a_1",
    );
    const res = await handleCompanyResendWebhook(req, COMPANY_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, applied: true });
    expect(store.notifications[0].state).toBe("needs_review");
  });

  it("company route skips an unreadable previous version and still verifies the current secret", async () => {
    store.providerConfigs.push({
      id: "pc-a",
      company_id: COMPANY_A,
      provider: "resend",
      is_enabled: true,
      secrets_version: 2,
      // The save that put V2 in place recorded V1 as the previous key.
      webhook_previous_secret_version: 1,
      webhook_secret_rotated_at: new Date().toISOString(),
    });
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V1, 1);
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V2, 2);
    // Damage version 1 so it cannot be decrypted.
    store.secrets[0].auth_tag = encodeByteaHex(Buffer.alloc(16));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    store.notifications.push({
      id: "notif-a-cur",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_a_cur",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      `https://ijary.app/api/public/webhooks/resend/${COMPANY_A}`,
      SECRET_A_V2,
      "em_a_cur",
      "svix_a_cur",
    );
    const res = await handleCompanyResendWebhook(req, COMPANY_A);
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith("RESEND_WEBHOOK_SECRET_UNREADABLE", { version: 1 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_A_V1);
    warn.mockRestore();
  });

  it("company route refuses the previous secret once the 72h grace window has passed", async () => {
    store.providerConfigs.push({
      id: "pc-a",
      company_id: COMPANY_A,
      provider: "resend",
      is_enabled: true,
      secrets_version: 2,
      webhook_previous_secret_version: 1,
      webhook_secret_rotated_at: "2026-01-02T00:00:00Z",
    });
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V1, 1);
    seedSecret(COMPANY_A, "pc-a", SECRET_A_V2, 2);
    store.notifications.push({
      id: "notif-a-old",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_a_old",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      `https://ijary.app/api/public/webhooks/resend/${COMPANY_A}`,
      SECRET_A_V1,
      "em_a_old",
      "svix_a_old",
    );
    const res = await handleCompanyResendWebhook(req, COMPANY_A);
    expect(res.status).toBe(401);
    expect(store.notifications[0].state).toBe("sent");
  });

  it("company B's webhook event never touches company A's notification row", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    store.providerConfigs.push({
      id: "pc-b",
      company_id: COMPANY_B,
      provider: "resend",
      is_enabled: true,
      secrets_version: 1,
    });
    seedSecret(COMPANY_B, "pc-b", SECRET_B_V1, 1);
    store.notifications.push({
      id: "notif-a-isolated",
      company_id: COMPANY_A,
      state: "sent",
      provider_message_id: "em_a_secret_id",
      failure_reason: null,
    });

    const req = signedWebhookRequest(
      `https://ijary.app/api/public/webhooks/resend/${COMPANY_B}`,
      SECRET_B_V1,
      "em_a_secret_id",
      "svix_b_cross",
    );
    const res = await handleCompanyResendWebhook(req, COMPANY_B);
    // Within race window for company B (unmatched inside B), returns 503 retryable,
    // and company A's notification row remains untouched.
    expect(res.status).toBe(503);
    expect(store.notifications[0].state).toBe("sent");
    expect(store.notifications[0].failure_reason).toBeNull();
  });
});
