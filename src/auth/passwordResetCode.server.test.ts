import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  decoyChannels,
  generateResetCode,
  hashResetCode,
  hashResetIdentifier,
  identifierHints,
  isDeliverableEmail,
  normalizeResetIdentifier,
  runWithinDeadline,
  withResponseFloor,
  type FloorClock,
} from "@/auth/passwordResetCode.server";

const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
const BOTH = ["email", "whatsapp"] as const;

beforeEach(() => {
  vi.stubEnv("INTEGRATIONS_MASTER_KEY", TEST_MASTER_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("generateResetCode", () => {
  it("always returns exactly six digits, keeping leading zeros", () => {
    for (let i = 0; i < 200; i += 1) expect(generateResetCode()).toMatch(/^\d{6}$/);
  });
});

describe("hashResetCode", () => {
  it("is deterministic for the same request and code", () => {
    expect(hashResetCode("req-1", "123456")).toBe(hashResetCode("req-1", "123456"));
  });

  it("binds the code to its request, so one code hashes differently per request", () => {
    expect(hashResetCode("req-1", "123456")).not.toBe(hashResetCode("req-2", "123456"));
  });

  it("never contains the code itself", () => {
    expect(hashResetCode("req-1", "123456")).not.toContain("123456");
  });

  it("depends on the master key", () => {
    const first = hashResetCode("req-1", "123456");
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", OTHER_MASTER_KEY);

    expect(hashResetCode("req-1", "123456")).not.toBe(first);
  });

  it.each(["", "c2hvcnQ="])("refuses to hash with a missing or short key (%j)", (key) => {
    vi.stubEnv("INTEGRATIONS_MASTER_KEY", key);

    expect(() => hashResetCode("req-1", "123456")).toThrow(/32-byte key/);
  });
});

describe("normalizeResetIdentifier", () => {
  it("lowercases an email and a username", () => {
    expect(normalizeResetIdentifier("  Waleed@Example.COM ")).toBe("email:waleed@example.com");
    expect(normalizeResetIdentifier("Waleed.M")).toBe("username:waleed.m");
  });

  it("reduces every spelling of a Kuwaiti phone to the same national digits", () => {
    expect(normalizeResetIdentifier("+965 5123 4567")).toBe(normalizeResetIdentifier("51234567"));
  });
});

describe("hashResetIdentifier", () => {
  it("matches across spellings of the same identifier", () => {
    expect(hashResetIdentifier("c1:staff", "User@x.com")).toBe(
      hashResetIdentifier("c1:staff", "user@x.com"),
    );
  });

  it("differs per scope, so a company or audience never shares a key", () => {
    const base = hashResetIdentifier("c1:staff", "user@x.com");

    expect(hashResetIdentifier("c2:staff", "user@x.com")).not.toBe(base);
    expect(hashResetIdentifier("c1:renter", "user@x.com")).not.toBe(base);
  });
});

describe("isDeliverableEmail", () => {
  it("accepts a real address", () => {
    expect(isDeliverableEmail("owner@company.com")).toBe(true);
  });

  it.each([null, undefined, "", "not-an-email", "u1@auth.ijary.invalid", "X@USERS.LOCAL"])(
    "rejects %j",
    (value) => {
      expect(isDeliverableEmail(value)).toBe(false);
    },
  );
});

describe("decoyChannels", () => {
  /**
   * يحسب الوجهات الوهمية لمعرّف ضمن نطاق شركة ثابت.
   */
  function decoyFor(identifier: string, enabled: ReadonlyArray<"email" | "whatsapp">) {
    return decoyChannels(hashResetIdentifier("c1:staff", identifier), identifier, enabled);
  }

  it("is stable for the same identifier", () => {
    expect(decoyFor("ghost", BOTH)).toEqual(decoyFor("ghost", BOTH));
  });

  it("offers only the channels the company has enabled", () => {
    expect(decoyFor("ghost", ["email"]).map((c) => c.channel)).toEqual(["email"]);
    expect(decoyFor("ghost", ["whatsapp"]).map((c) => c.channel)).toEqual(["whatsapp"]);
    expect(decoyFor("ghost", [])).toEqual([]);
  });

  it("varies the channel set across identifiers when both are enabled", () => {
    const sets = new Set(
      Array.from({ length: 60 }, (_, i) =>
        decoyFor(`ghost-${i}`, BOTH)
          .map((c) => c.channel)
          .join("+"),
      ),
    );

    expect(sets).toEqual(new Set(["email", "whatsapp", "email+whatsapp"]));
  });

  it("masks a typed email exactly as a real account would show it", () => {
    expect(decoyFor("ghost@example.com", ["email"])).toEqual([
      { channel: "email", masked: "g***@example.com" },
    ]);
  });

  it("masks a typed phone exactly as a real account would show it", () => {
    expect(decoyFor("51234567", ["whatsapp"])).toEqual([
      { channel: "whatsapp", masked: "****4567" },
    ]);
  });

  it("shows the generic label for a username, as a real username does", () => {
    expect(decoyFor("ghost", BOTH).every((c) => c.masked === null)).toBe(true);
  });
});

describe("identifierHints", () => {
  it("masks only the channel the typed identifier describes", () => {
    expect(identifierHints("owner@danat.com", BOTH)).toEqual([
      { channel: "email", masked: "o***@danat.com" },
      { channel: "whatsapp", masked: null },
    ]);
    expect(identifierHints("51234567", BOTH)).toEqual([
      { channel: "email", masked: null },
      { channel: "whatsapp", masked: "****4567" },
    ]);
  });

  it("never masks anything for a username", () => {
    expect(identifierHints("owner", BOTH)).toEqual([
      { channel: "email", masked: null },
      { channel: "whatsapp", masked: null },
    ]);
  });
});

describe("runWithinDeadline", () => {
  it("returns as soon as the task finishes", async () => {
    const task = vi.fn(async () => "done");

    await runWithinDeadline("send", task, 1000);

    expect(task).toHaveBeenCalledOnce();
  });

  it("stops waiting at the deadline while the task keeps running in the background", async () => {
    let finish: () => void = () => {};
    let finished = false;
    const task = () =>
      new Promise<void>((resolve) => {
        finish = () => {
          finished = true;
          resolve();
        };
      });

    await runWithinDeadline("send", task, 5);

    expect(finished).toBe(false);
    finish();
    expect(finished).toBe(true);
  });

  it("swallows a failing task and logs only a fixed code", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runWithinDeadline("send", async () => Promise.reject(new Error("secret 123456")), 1000),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith("[password-reset] send failed: DELIVERY_TASK_FAILED");
    expect(JSON.stringify(error.mock.calls)).not.toContain("123456");
    error.mockRestore();
  });
});

describe("withResponseFloor", () => {
  /**
   * يبني ساعة وهمية تقرأ صفراً ثم الزمن المنقضي المعطى، وتسجّل مدد الانتظار.
   */
  function fakeClock(elapsedMs: number): FloorClock & { slept: number[] } {
    const readings = [0, elapsedMs];
    const slept: number[] = [];
    return {
      slept,
      now: () => readings.shift() ?? elapsedMs,
      sleep: async (ms) => {
        slept.push(ms);
      },
    };
  }

  it("pads a fast answer up to the floor", async () => {
    const clock = fakeClock(200);

    await expect(withResponseFloor("start", async () => "ok", clock, 1500)).resolves.toBe("ok");
    expect(clock.slept).toEqual([1300]);
  });

  it("pads a failure too, then rethrows it", async () => {
    const clock = fakeClock(100);
    const failing = async () => {
      throw new Error("boom");
    };

    await expect(withResponseFloor("send", failing, clock, 1500)).rejects.toThrow("boom");
    expect(clock.slept).toEqual([1400]);
  });

  it("does not wait, and logs, when the work already took longer than the floor", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = fakeClock(2000);

    await withResponseFloor("send", async () => null, clock, 1500);

    expect(clock.slept).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("2000 ms"));
    warn.mockRestore();
  });
});
