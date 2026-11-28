import { afterEach, describe, expect, it, vi } from "vitest";

import { updatePasswordWithOutcome } from "@/auth/passwordUpdateOutcome.server";

afterEach(() => {
  vi.useRealTimers();
});

describe("updatePasswordWithOutcome", () => {
  it("reports success when GoTrue returns no error", async () => {
    await expect(updatePasswordWithOutcome(async () => ({ error: null }))).resolves.toEqual({
      kind: "ok",
    });
  });

  it.each([400, 422])("treats HTTP %i as a definitive rejection", async (status) => {
    await expect(
      updatePasswordWithOutcome(async () => ({ error: { message: "weak", status } })),
    ).resolves.toEqual({ kind: "rejected", message: "weak" });
  });

  it.each([408, 500, 503, undefined])(
    "treats status %s as ambiguous, since the write may have landed",
    async (status) => {
      const outcome = await updatePasswordWithOutcome(async () => ({
        error: { message: "upstream", status },
      }));

      expect(outcome).toEqual({ kind: "ambiguous", message: "upstream" });
    },
  );

  it("treats a thrown network error as ambiguous", async () => {
    const outcome = await updatePasswordWithOutcome(async () => {
      throw new Error("fetch failed");
    });

    expect(outcome).toEqual({ kind: "ambiguous", message: "fetch failed" });
  });

  it("gives up after the timeout and reports ambiguous", async () => {
    vi.useFakeTimers();
    const pending = updatePasswordWithOutcome(() => new Promise(() => {}), 10_000);

    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({
      kind: "ambiguous",
      message: "GoTrue did not answer within 10s",
    });
  });
});
