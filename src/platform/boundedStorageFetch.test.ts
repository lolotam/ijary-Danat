import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoundedStorageFetch } from "@/platform/boundedStorageFetch";
import { COMPANY_DELETION_ATTEMPT_EXPIRED } from "@/platform/companyDeletionLease";

const REMOVE_URL = "https://storage.example.test/object/branding";
const LIST_URL = "https://storage.example.test/object/list/branding";
const REMOVE: RequestInit = { method: "DELETE" };
const LIST: RequestInit = { method: "POST" };
const BUDGET_MS = 1_000;

/** `fetch` وهمي لا يرد أبداً، ولا ينتهي طلبه إلا حين تُقطع إشارته. */
function silentFetch() {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
}

describe("createBoundedStorageFetch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<{ status: number; confirmed: boolean }>([
    { status: 200, confirmed: true },
    { status: 204, confirmed: true },
    { status: 400, confirmed: false },
    { status: 403, confirmed: false },
    { status: 404, confirmed: false },
    { status: 429, confirmed: false },
    { status: 502, confirmed: false },
    { status: 503, confirmed: false },
    { status: 504, confirmed: false },
  ])(
    "counts a removal answered $status as confirmed: $confirmed",
    async ({ status, confirmed }) => {
      const base = vi.fn(async () => new Response(null, { status }));
      const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

      const response = await requests.fetch(REMOVE_URL, REMOVE);
      requests.close();

      expect(response.status).toBe(status);
      expect(requests.allRemovalsConfirmed()).toBe(confirmed);
    },
  );

  it("counts a failed removal passed as a Request object as unconfirmed", async () => {
    const base = vi.fn(async () => new Response(null, { status: 503 }));
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    await requests.fetch(new Request(REMOVE_URL, REMOVE));
    requests.close();

    expect(requests.allRemovalsConfirmed()).toBe(false);
  });

  it("sends a removal without following redirects and counts a 303 as unconfirmed", async () => {
    const base = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(null, {
          status: init?.redirect === "manual" ? 303 : 200,
          headers: { Location: "https://storage.example.test/elsewhere" },
        }),
    );
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    const response = await requests.fetch(REMOVE_URL, REMOVE);
    requests.close();

    expect(response.status).toBe(303);
    expect(requests.allRemovalsConfirmed()).toBe(false);
  });

  it("does not count a failed list against the removals", async () => {
    const base = vi.fn(async () => new Response(null, { status: 503 }));
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    const response = await requests.fetch(LIST_URL, LIST);
    requests.close();

    expect(response.status).toBe(503);
    expect(requests.allRemovalsConfirmed()).toBe(true);
  });

  it.each([
    { kind: "removal", url: REMOVE_URL, init: REMOVE, confirmed: false },
    { kind: "list", url: LIST_URL, init: LIST, confirmed: true },
  ])(
    "aborts a $kind still open at the deadline (removals confirmed: $confirmed)",
    async ({ url, init, confirmed }) => {
      vi.useFakeTimers();
      const base = silentFetch();
      const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

      const pending = requests.fetch(url, init);
      const rejected = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(BUDGET_MS);
      await rejected;

      const [, sent] = base.mock.calls[0];
      expect(sent?.signal?.aborted).toBe(true);
      expect(requests.allRemovalsConfirmed()).toBe(confirmed);
    },
  );

  it.each([
    { kind: "removal", url: REMOVE_URL, init: REMOVE, confirmed: false },
    { kind: "list", url: LIST_URL, init: LIST, confirmed: true },
  ])(
    "counts a network failure on a $kind (removals confirmed: $confirmed)",
    async ({ url, init, confirmed }) => {
      const base = vi.fn(async () => {
        throw new TypeError("fetch failed");
      });
      const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

      await expect(requests.fetch(url, init)).rejects.toThrow("fetch failed");
      requests.close();

      expect(requests.allRemovalsConfirmed()).toBe(confirmed);
    },
  );

  it("refuses a removal after the deadline without sending it", async () => {
    const base = vi.fn(async () => new Response(null));
    const requests = createBoundedStorageFetch(Date.now() - 1, base);

    await expect(requests.fetch(REMOVE_URL, REMOVE)).rejects.toThrow(
      new Error(COMPANY_DELETION_ATTEMPT_EXPIRED),
    );
    requests.close();

    expect(base).not.toHaveBeenCalled();
    expect(requests.allRemovalsConfirmed()).toBe(true);
  });

  it("keeps the caller's own signal working alongside the budget", async () => {
    const base = silentFetch();
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);
    const caller = new AbortController();

    const pending = requests.fetch(REMOVE_URL, { ...REMOVE, signal: caller.signal });
    caller.abort();
    await expect(pending).rejects.toThrow();
    requests.close();

    expect(requests.allRemovalsConfirmed()).toBe(false);
  });

  it("keeps the signal of a Request input working when init carries none", async () => {
    const base = silentFetch();
    // A budget long enough that only the caller's cancel can end the request.
    const requests = createBoundedStorageFetch(Date.now() + 60_000, base);
    const caller = new AbortController();

    const pending = requests.fetch(new Request(REMOVE_URL, { ...REMOVE, signal: caller.signal }));
    caller.abort(new Error("CALLER_CANCELLED"));
    await expect(pending).rejects.toThrow("CALLER_CANCELLED");
    requests.close();

    expect(requests.allRemovalsConfirmed()).toBe(false);
  });

  it("drops the signal of a Request input when init sets signal to null", async () => {
    const base = vi.fn(async () => new Response(null));
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);
    const caller = new AbortController();
    caller.abort(new Error("CALLER_CANCELLED"));

    const response = await requests.fetch(
      new Request(REMOVE_URL, { ...REMOVE, signal: caller.signal }),
      { signal: null },
    );
    requests.close();

    expect(response.ok).toBe(true);
    expect(requests.allRemovalsConfirmed()).toBe(true);
  });

  it("refuses a removal whose signal is already aborted without counting it", async () => {
    const base = vi.fn(async () => new Response(null));
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);
    const caller = new AbortController();
    caller.abort(new Error("CALLER_CANCELLED"));

    await expect(requests.fetch(REMOVE_URL, { ...REMOVE, signal: caller.signal })).rejects.toThrow(
      "CALLER_CANCELLED",
    );
    requests.close();

    expect(base).not.toHaveBeenCalled();
    expect(requests.allRemovalsConfirmed()).toBe(true);
  });
});
