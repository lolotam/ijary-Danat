import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import {
  isDefinitivePermitRejection,
  PASSWORD_PERMIT_FAILED,
  PasswordPermitFailedError,
  PasswordPermitRejectedError,
  PasswordWriteBusyError,
  type PasswordWriteStore,
  writePasswordUnderReservation,
} from "./passwordWrite.server";

/**
 * ترتيب خطوات الكتابة تحت الحجز (D7): التصريح قبل GoTrue، والتعويض عند الرفض، ورموز
 * السجل الثابتة لكل خطوة لاحقة.
 */

/** ما يردّ به المخزن الوهمي لكل خطوة: قيمة، أو خطأ يُرمى، أو قائمة تُستهلك بالترتيب. */
type StepAnswer = boolean | Error;

/** خطوات المخزن الوهمي التي تردّ بقيمة. */
type StepName = "permit" | "finalize" | "hold" | "revokePermit";

/**
 * يبني مخزناً وهمياً يسجّل ترتيب الخطوات ويردّ بما يُعطى لكل خطوة.
 */
function fakeStore(answers: Partial<Record<StepName, StepAnswer | StepAnswer[]>> = {}) {
  const calls: string[] = [];
  /**
   * يسجّل الخطوة ثم يعيد جوابها (التالي في القائمة إن كانت قائمة) أو يرمي خطأها.
   */
  const step = (name: StepName) => async () => {
    calls.push(name);
    const given = answers[name];
    const answer = (Array.isArray(given) ? given.shift() : given) ?? true;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const store: PasswordWriteStore = {
    permit: step("permit"),
    finalize: step("finalize"),
    hold: step("hold"),
    revokePermit: step("revokePermit"),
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

  it("logs only the fixed PASSWORD_PERMIT_FAILED code, never the database text, when the permit fails", async () => {
    const { store, calls } = fakeStore({ permit: new Error("relation does not exist") });
    const run = vi.fn(async () => ({ error: null }));

    await expect(writePasswordUnderReservation(store, run, { scope: "t" })).resolves.toEqual({
      kind: "ambiguous",
    });

    expect(run).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "hold"]);
    expect(loggedLines()).toContain(`[t] ${PASSWORD_PERMIT_FAILED}`);
    expect(loggedLines().join("\n")).not.toContain("relation does not exist");
  });

  it("treats a failed permit RPC as ambiguous: holds, sweeps, never calls GoTrue, revokes, or reopens", async () => {
    const { store, calls } = fakeStore({ permit: new Error("relation does not exist") });
    const run = vi.fn(async () => ({ error: null }));
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });
    const signOutOnAmbiguous = vi.fn(async () => {
      calls.push("sign-out");
      return { error: null };
    });

    await expect(
      writePasswordUnderReservation(store, run, { scope: "t", onRejected, signOutOnAmbiguous }),
    ).resolves.toEqual({ kind: "ambiguous" });

    expect(run).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "hold", "sign-out"]);
    expect(loggedLines()).toContain(`[t] ${PASSWORD_PERMIT_FAILED}`);
    expect(loggedLines().join("\n")).not.toContain("relation does not exist");
  });

  it("revokes permit, logs PASSWORD_PERMIT_FAILED, reopens, releases, and throws PasswordPermitFailedError without holding or signing out when permit is definitively rejected", async () => {
    const { store, calls } = fakeStore({ permit: new PasswordPermitRejectedError() });
    const run = vi.fn(async () => ({ error: null }));
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });
    const signOutOnAmbiguous = vi.fn(async () => {
      calls.push("sign-out");
      return { error: null };
    });

    await expect(
      writePasswordUnderReservation(store, run, { scope: "t", onRejected, signOutOnAmbiguous }),
    ).rejects.toBeInstanceOf(PasswordPermitFailedError);

    expect(run).not.toHaveBeenCalled();
    expect(signOutOnAmbiguous).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "revokePermit", "reopen", "release"]);
    expect(loggedLines()).toContain(`[t] ${PASSWORD_PERMIT_FAILED}`);
  });

  it("treats a definitive permit rejection whose revoke returns false as busy: releases without reopening, holding, or signing out", async () => {
    const { store, calls } = fakeStore({
      permit: new PasswordPermitRejectedError(),
      revokePermit: false,
    });
    const run = vi.fn(async () => ({ error: null }));
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });
    const signOutOnAmbiguous = vi.fn(async () => {
      calls.push("sign-out");
      return { error: null };
    });

    await expect(
      writePasswordUnderReservation(store, run, { scope: "t", onRejected, signOutOnAmbiguous }),
    ).rejects.toBeInstanceOf(PasswordWriteBusyError);

    expect(run).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
    expect(signOutOnAmbiguous).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "revokePermit", "release"]);
    expect(loggedLines()).toContain("[t] PASSWORD_PERMIT_REFUSED");
  });

  it("treats a definitive permit rejection whose revoke throws as ambiguous: holds, sweeps, never reopens", async () => {
    const { store, calls } = fakeStore({
      permit: new PasswordPermitRejectedError(),
      revokePermit: new Error("connection reset"),
    });
    const run = vi.fn(async () => ({ error: null }));
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });
    const signOutOnAmbiguous = vi.fn(async () => {
      calls.push("sign-out");
      return { error: null };
    });

    await expect(
      writePasswordUnderReservation(store, run, { scope: "t", onRejected, signOutOnAmbiguous }),
    ).resolves.toEqual({ kind: "ambiguous" });

    expect(run).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
    expect(calls).toEqual(["permit", "revokePermit", "hold", "sign-out"]);
    expect(loggedLines()).toEqual(
      expect.arrayContaining([
        "[t] PASSWORD_PERMIT_REVOKE_FAILED",
        `[t] ${PASSWORD_PERMIT_FAILED}`,
      ]),
    );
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

  it("retries a hold that threw once and logs nothing for it when the retry lands", async () => {
    const { store, calls } = fakeStore({ hold: [new Error("connection reset"), true] });
    const run = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await writePasswordUnderReservation(store, run, { scope: "t" });

    expect(calls).toEqual(["permit", "hold", "hold"]);
    expect(loggedLines()).not.toContain("[t] PASSWORD_HOLD_FAILED");
  });

  it("logs only the fixed PASSWORD_HOLD_FAILED code when the hold throws twice", async () => {
    const { store, calls } = fakeStore({
      hold: [new Error("connection reset"), new Error("connection reset")],
    });
    const run = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await expect(writePasswordUnderReservation(store, run, { scope: "t" })).resolves.toEqual({
      kind: "ambiguous",
    });
    expect(calls).toEqual(["permit", "hold", "hold"]);
    expect(loggedLines()).toContain("[t] PASSWORD_HOLD_FAILED");
    expect(loggedLines().join("\n")).not.toContain("connection reset");
  });

  it("reopens the credential only after revoking an unspent permit on a definitive refusal", async () => {
    const { store, calls } = fakeStore();
    const onRejected = vi.fn(async () => {
      calls.push("reopen");
    });
    const refused = async () => {
      calls.push("gotrue");
      return { error: { message: "weak password", status: 422 } };
    };

    await expect(
      writePasswordUnderReservation(store, refused, { scope: "t", onRejected }),
    ).resolves.toEqual({ kind: "rejected", message: "weak password" });
    expect(calls).toEqual(["permit", "gotrue", "revokePermit", "reopen", "release"]);
  });

  it.each([
    { label: "already spent", revokePermit: false as StepAnswer, logged: "PASSWORD_PERMIT_SPENT" },
    {
      label: "unknown after a failed revoke",
      revokePermit: new Error("connection reset"),
      logged: "PERMIT_REVOKE_FAILED",
    },
  ])(
    "treats a refusal whose permit is $label as ambiguous: holds, sweeps, never reopens",
    async ({ revokePermit, logged }) => {
      const { store, calls } = fakeStore({ revokePermit });
      const onRejected = vi.fn(async () => {});
      const signOutOnAmbiguous = vi.fn(async () => {
        calls.push("sign-out");
        return { error: null };
      });

      await expect(
        writePasswordUnderReservation(
          store,
          async () => ({ error: { message: "weak password", status: 422 } }),
          { scope: "t", onRejected, signOutOnAmbiguous },
        ),
      ).resolves.toEqual({ kind: "ambiguous" });
      expect(onRejected).not.toHaveBeenCalled();
      expect(calls).toEqual(["permit", "revokePermit", "hold", "sign-out"]);
      expect(loggedLines()).toContain(`[t] ${logged}`);
    },
  );

  it("sweeps the sessions after the hold on an ambiguous answer, and never on a success", async () => {
    const { store, calls } = fakeStore();
    const signOutOnAmbiguous = vi.fn(async () => {
      calls.push("sign-out");
      return { error: null };
    });
    const lost = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await writePasswordUnderReservation(store, lost, { scope: "t", signOutOnAmbiguous });
    expect(calls).toEqual(["permit", "hold", "sign-out"]);

    await writePasswordUnderReservation(store, async () => ({ error: null }), {
      scope: "t",
      signOutOnAmbiguous,
    });
    expect(signOutOnAmbiguous).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "refused",
      hold: false as StepAnswer | StepAnswer[],
      logged: "PASSWORD_HOLD_REFUSED",
    },
    {
      label: "failed twice",
      hold: [new Error("connection reset"), new Error("connection reset")],
      logged: "PASSWORD_HOLD_FAILED",
    },
    {
      // The first call may have committed before its answer was lost.
      label: "lost and then answered false on the retry",
      hold: [new Error("connection reset"), false],
      logged: "PASSWORD_HOLD_FAILED",
    },
  ])(
    "still sweeps the sessions and logs $logged when the hold was $label",
    async ({ hold, logged }) => {
      const { store } = fakeStore({ hold });
      const signOutOnAmbiguous = vi.fn(async () => ({ error: null }));

      await expect(
        writePasswordUnderReservation(
          store,
          async () => {
            throw new Error("fetch failed");
          },
          { scope: "t", signOutOnAmbiguous },
        ),
      ).resolves.toEqual({ kind: "ambiguous" });
      expect(signOutOnAmbiguous).toHaveBeenCalledTimes(1);
      expect(loggedLines()).toContain(`[t] ${logged}`);
    },
  );

  it("keeps the ambiguous answer and logs SESSION_REVOKE_FAILED when the sweep fails", async () => {
    const { store } = fakeStore();
    const signOutOnAmbiguous = vi.fn(async () => ({ error: { message: "rpc unavailable" } }));

    await expect(
      writePasswordUnderReservation(
        store,
        async () => {
          throw new Error("fetch failed");
        },
        { scope: "t", signOutOnAmbiguous },
      ),
    ).resolves.toEqual({ kind: "ambiguous" });
    expect(loggedLines()).toContain("[t] SESSION_REVOKE_FAILED");
    expect(loggedLines().join("\n")).not.toContain("rpc unavailable");
  });

  it("keeps a finalize that no longer owns the reservation as success and logs RESERVATION_NOT_OWNED", async () => {
    const { store } = fakeStore({ finalize: false });

    await expect(
      writePasswordUnderReservation(store, async () => ({ error: null }), { scope: "t" }),
    ).resolves.toEqual({ kind: "ok", revokeFailed: false });
    expect(loggedLines()).toContain("[t] RESERVATION_NOT_OWNED");
    expect(loggedLines()).not.toContain("[t] FORCED_CHANGE_FLAG_KEPT");
  });

  it("reports a cleanup failure when a finalize that had to clear the flag no longer owns the lease", async () => {
    const store = { ...fakeStore({ finalize: false }).store, finalizeMustOwn: true };

    await expect(
      writePasswordUnderReservation(store, async () => ({ error: null }), { scope: "t" }),
    ).resolves.toEqual({ kind: "ok", revokeFailed: true });
    expect(loggedLines()).toContain("[t] FORCED_CHANGE_FLAG_KEPT");
  });

  it("reports revokeFailed when the finalize throws", async () => {
    const { store } = fakeStore({ finalize: new Error("connection reset") });

    await expect(
      writePasswordUnderReservation(store, async () => ({ error: null }), { scope: "t" }),
    ).resolves.toEqual({ kind: "ok", revokeFailed: true });
    expect(loggedLines()).toContain("[t] CREDENTIAL_REVOKE_FAILED");
    expect(loggedLines().join("\n")).not.toContain("connection reset");
  });
});

describe("isDefinitivePermitRejection", () => {
  test.each([
    { label: "SQLSTATE permission error 42501", error: { code: "42501" }, expected: true },
    { label: "SQLSTATE raise exception P0001", error: { code: "P0001" }, expected: true },
    { label: "SQLSTATE serialization failure 40001", error: { code: "40001" }, expected: true },
    {
      label: "SQLSTATE object not in prerequisite state 55000",
      error: { code: "55000" },
      expected: true,
    },
    {
      label: "SQLSTATE invalid text representation 22P02",
      error: { code: "22P02" },
      expected: true,
    },
    { label: "PostgREST error PGRST202", error: { code: "PGRST202" }, expected: true },
    { label: "PostgREST JWT error PGRST301", error: { code: "PGRST301" }, expected: true },
    { label: "SQLSTATE query canceled 57014", error: { code: "57014" }, expected: false },
    { label: "SQLSTATE admin shutdown 57P01", error: { code: "57P01" }, expected: false },
    {
      label: "SQLSTATE statement completion unknown 40003",
      error: { code: "40003" },
      expected: false,
    },
    { label: "SQLSTATE insufficient resources 53100", error: { code: "53100" }, expected: false },
    { label: "SQLSTATE internal error XX000", error: { code: "XX000" }, expected: false },
    {
      label: "SQLSTATE in failed sql transaction 25P02",
      error: { code: "25P02" },
      expected: false,
    },
    { label: "PostgREST connection error PGRST001", error: { code: "PGRST001" }, expected: false },
    { label: "PostgREST row-count error PGRST116", error: { code: "PGRST116" }, expected: false },
    { label: "SQLSTATE connection exception 08006", error: { code: "08006" }, expected: false },
    { label: "empty code", error: { code: "" }, expected: false },
    { label: "undefined code", error: { code: undefined }, expected: false },
    { label: "null error", error: null, expected: false },
  ])("returns $expected for $label", ({ error, expected }) => {
    expect(isDefinitivePermitRejection(error)).toBe(expected);
  });
});
