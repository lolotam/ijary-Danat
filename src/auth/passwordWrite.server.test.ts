import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PASSWORD_PERMIT_FAILED,
  PasswordWriteBusyError,
  type PasswordWriteStore,
  writePasswordUnderReservation,
} from "./passwordWrite.server";

/**
 * ترتيب خطوات الكتابة تحت الحجز (D7): التصريح قبل GoTrue، والتعويض عند الرفض، ورموز
 * السجل الثابتة لكل خطوة لاحقة.
 */

/** ما يردّ به المخزن الوهمي لكل خطوة: قيمة، أو خطأ يُرمى. */
type StepAnswer = boolean | Error;

/**
 * يبني مخزناً وهمياً يسجّل ترتيب الخطوات ويردّ بما يُعطى لكل خطوة.
 */
function fakeStore(answers: Partial<Record<"permit" | "finalize" | "hold", StepAnswer>> = {}) {
  const calls: string[] = [];
  /**
   * يسجّل الخطوة ثم يعيد جوابها أو يرمي خطأها.
   */
  const step = (name: "permit" | "finalize" | "hold") => async () => {
    calls.push(name);
    const answer = answers[name] ?? true;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const store: PasswordWriteStore = {
    permit: step("permit"),
    finalize: step("finalize"),
    hold: step("hold"),
    release: async () => {
      calls.push("release");
    },
  };
  return { store, calls };
}

/** سجلات `console.error` كما كُتبت، نصاً واحداً لكل سطر. */
function loggedLines(): string[] {
  return vi.mocked(console.error).mock.calls.map((args) => args.join(" "));
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("writePasswordUnderReservation", () => {
  it("takes the permit before GoTrue and finalizes after it", async () => {
    const { store, calls } = fakeStore();
    const run = vi.fn(async () => {
      calls.push("gotrue");
      return { error: null };
    });

    await expect(writePasswordUnderReservation(store, run, { scope: "t" })).resolves.toEqual({
      kind: "ok",
      revokeFailed: false,
    });
    expect(calls).toEqual(["permit", "gotrue", "finalize"]);
  });

  it("writes nothing, gives the credential back and answers busy when the permit is refused", async () => {
    const { store, calls } = fakeStore({ permit: false });
    const run = vi.fn(async () => ({ error: null }));
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });

    await expect(
      writePasswordUnderReservation(store, run, { scope: "t", onRejected }),
    ).rejects.toBeInstanceOf(PasswordWriteBusyError);
    expect(run).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "reopen", "release"]);
    expect(loggedLines()).toContain("[t] PASSWORD_PERMIT_REFUSED");
  });

  it("throws the fixed PASSWORD_PERMIT_FAILED code, never the database text, when the permit fails", async () => {
    const { store, calls } = fakeStore({ permit: new Error("relation does not exist") });
    const run = vi.fn(async () => ({ error: null }));

    await expect(writePasswordUnderReservation(store, run, { scope: "t" })).rejects.toThrow(
      new Error(PASSWORD_PERMIT_FAILED),
    );
    expect(run).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "release"]);
    expect(loggedLines().join("\n")).not.toContain("relation does not exist");
  });

  it("logs PASSWORD_HOLD_REFUSED when the hold no longer owns the reservation", async () => {
    const { store, calls } = fakeStore({ hold: false });
    const run = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await expect(writePasswordUnderReservation(store, run, { scope: "t" })).resolves.toEqual({
      kind: "ambiguous",
    });
    expect(calls).toEqual(["permit", "hold"]);
    expect(loggedLines()).toEqual(
      expect.arrayContaining(["[t] PASSWORD_HOLD_REFUSED", "[t] PASSWORD_UPDATE_AMBIGUOUS"]),
    );
  });

  it("keeps a finalize that no longer owns the reservation as success and logs RESERVATION_NOT_OWNED", async () => {
    const { store } = fakeStore({ finalize: false });

    await expect(
      writePasswordUnderReservation(store, async () => ({ error: null }), { scope: "t" }),
    ).resolves.toEqual({ kind: "ok", revokeFailed: false });
    expect(loggedLines()).toContain("[t] RESERVATION_NOT_OWNED");
  });

  it("reports revokeFailed only when the finalize throws", async () => {
    const { store } = fakeStore({ finalize: new Error("connection reset") });

    await expect(
      writePasswordUnderReservation(store, async () => ({ error: null }), { scope: "t" }),
    ).resolves.toEqual({ kind: "ok", revokeFailed: true });
    expect(loggedLines()).toContain("[t] CREDENTIAL_REVOKE_FAILED");
    expect(loggedLines().join("\n")).not.toContain("connection reset");
  });
});
