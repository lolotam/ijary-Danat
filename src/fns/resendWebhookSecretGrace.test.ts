import { describe, expect, it } from "vitest";

import {
  PREVIOUS_WEBHOOK_SECRET_GRACE_MS,
  selectVerifiableSecrets,
  type DecryptedWebhookSecret,
} from "@/routes/api/public/webhooks/resend.$companyId";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const OLD = "2026-01-01T00:00:00Z";

/**
 * يبني إصداراً مفكوكاً من سرّ الويب هوك، أُنشئ قبل `ageMs` من الآن.
 */
function secret(version: number, value: string, ageMs: number): DecryptedWebhookSecret {
  return { version, value, created_at: new Date(NOW - ageMs).toISOString() };
}

describe("selectVerifiableSecrets (company Resend webhook rotation)", () => {
  it.each([
    ["inside the grace window keeps the previous secret", 60_000, ["whsec_new", "whsec_old"]],
    [
      "past the grace window drops the previous secret",
      PREVIOUS_WEBHOOK_SECRET_GRACE_MS + 1,
      ["whsec_new"],
    ],
  ])("%s", (_label, ageMs, expected) => {
    const rows = [
      secret(3, "whsec_new", ageMs),
      { version: 2, value: "whsec_old", created_at: OLD },
    ];
    expect(selectVerifiableSecrets(rows, 3, NOW)).toEqual(expected);
  });

  it("accepts nothing when the current version is missing or unreadable", () => {
    expect(
      selectVerifiableSecrets([{ version: 2, value: "whsec_old", created_at: OLD }], 3, NOW),
    ).toEqual([]);
  });

  it("skips re-saved copies of the current key and keeps the prior distinct key", () => {
    // v4 and v5 are ordinary re-saves that copied the v3 key forward.
    const rows = [
      secret(5, "whsec_new", 1_000),
      secret(4, "whsec_new", 2_000),
      secret(3, "whsec_new", 3_000),
      { version: 2, value: "whsec_old", created_at: OLD },
    ];
    expect(selectVerifiableSecrets(rows, 5, NOW)).toEqual(["whsec_new", "whsec_old"]);
  });

  it("measures the grace window from when the current key first appeared, not the last re-save", () => {
    const rows = [
      secret(4, "whsec_new", 1_000),
      secret(3, "whsec_new", PREVIOUS_WEBHOOK_SECRET_GRACE_MS + 1),
      { version: 2, value: "whsec_old", created_at: OLD },
    ];
    expect(selectVerifiableSecrets(rows, 4, NOW)).toEqual(["whsec_new"]);
  });

  it("accepts only the current key when the version before it is unreadable, never an older retired one", () => {
    // v2 failed to decrypt and is absent; v1 is a retired key that must not come back.
    const rows = [
      secret(3, "whsec_new", 1_000),
      { version: 1, value: "whsec_first", created_at: OLD },
    ];
    expect(selectVerifiableSecrets(rows, 3, NOW)).toEqual(["whsec_new"]);
  });
});
