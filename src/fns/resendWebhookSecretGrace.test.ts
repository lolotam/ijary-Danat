import { describe, expect, it } from "vitest";

import {
  PREVIOUS_WEBHOOK_SECRET_GRACE_MS,
  selectVerifiableSecrets,
  type DecryptedWebhookSecret,
  type WebhookRotation,
} from "@/routes/api/public/webhooks/resend.$companyId";

const NOW = Date.parse("2026-11-28T12:00:00Z");

/** يبني إصداراً مفكوكاً من سرّ الويب هوك. */
function secret(version: number, value: string): DecryptedWebhookSecret {
  return { version, value };
}

/** يبني ما سجّله صف المزوّد عن آخر تدوير حدث قبل `ageMs` من الآن. */
function rotation(
  currentVersion: number,
  previousVersion: number | null,
  ageMs: number,
): WebhookRotation {
  return {
    currentVersion,
    previousVersion,
    rotatedAt: previousVersion === null ? null : new Date(NOW - ageMs).toISOString(),
  };
}

describe("selectVerifiableSecrets (company Resend webhook rotation)", () => {
  // v3 rotated away from the v2 key; v4 and v5 only re-saved it. The recorded
  // pointer (v2), not the version history, names the previous key.
  const rows = [secret(5, "whsec_new"), secret(2, "whsec_old"), secret(1, "whsec_first")];

  it.each([
    ["inside the grace window keeps the recorded previous key", 60_000, ["whsec_new", "whsec_old"]],
    [
      "past the grace window drops the previous key",
      PREVIOUS_WEBHOOK_SECRET_GRACE_MS + 1,
      ["whsec_new"],
    ],
  ])("%s", (_label, ageMs, expected) => {
    expect(selectVerifiableSecrets(rows, rotation(5, 2, ageMs), NOW)).toEqual(expected);
  });

  it("accepts only the current key when nothing was ever rotated", () => {
    expect(selectVerifiableSecrets(rows, rotation(5, null, 0), NOW)).toEqual(["whsec_new"]);
  });

  it("accepts nothing when the current version is missing or unreadable", () => {
    expect(selectVerifiableSecrets([secret(2, "whsec_old")], rotation(5, 2, 1_000), NOW)).toEqual(
      [],
    );
  });

  it("accepts only the current key when the recorded previous version is unreadable, never an older one", () => {
    const readable = [secret(5, "whsec_new"), secret(1, "whsec_first")];
    expect(selectVerifiableSecrets(readable, rotation(5, 2, 1_000), NOW)).toEqual(["whsec_new"]);
  });
});
