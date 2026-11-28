import { describe, expect, it } from "vitest";

import {
  PREVIOUS_WEBHOOK_SECRET_GRACE_MS,
  selectVerifiableSecretRows,
} from "@/routes/api/public/webhooks/resend.$companyId";

const NOW = Date.parse("2026-11-28T12:00:00Z");

/**
 * يبني صفّي إصدار حالي (أُنشئ قبل `ageMs`) وإصدار سابق لسرّ الويب هوك.
 */
function rows(ageMs: number) {
  return [
    { version: 3, created_at: new Date(NOW - ageMs).toISOString() },
    { version: 2, created_at: "2026-01-01T00:00:00Z" },
  ];
}

describe("selectVerifiableSecretRows (company Resend webhook rotation)", () => {
  it.each([
    ["inside the grace window keeps the previous secret", 60_000, [3, 2]],
    ["past the grace window drops the previous secret", PREVIOUS_WEBHOOK_SECRET_GRACE_MS + 1, [3]],
  ])("%s", (_label, ageMs, expected) => {
    expect(selectVerifiableSecretRows(rows(ageMs), 3, NOW).map((row) => row.version)).toEqual(
      expected,
    );
  });

  it("accepts nothing when the current version row is missing", () => {
    expect(selectVerifiableSecretRows([rows(0)[1]], 3, NOW)).toEqual([]);
  });
});
