import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoundedStorageFetch } from "@/platform/boundedStorageFetch";
import { COMPANY_DELETION_ATTEMPT_EXPIRED } from "@/platform/companyDeletionLease";

const URL = "https://storage.example.test/object/branding";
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

  it("counts an error response as answered", async () => {
    const base = vi.fn(async () => new Response("denied", { status: 403 }));
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    const response = await requests.fetch(URL);
    requests.close();

    expect(response.status).toBe(403);
    expect(requests.allRequestsAnswered()).toBe(true);
  });

  it("aborts a request still open at the deadline and counts it unanswered", async () => {
    vi.useFakeTimers();
    const base = silentFetch();
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    const pending = requests.fetch(URL);
    const rejected = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    await rejected;

    const [, init] = base.mock.calls[0];
    expect(init?.signal?.aborted).toBe(true);
    expect(requests.allRequestsAnswered()).toBe(false);
  });

  it("refuses a request after the deadline without sending it", async () => {
    const base = vi.fn(async () => new Response(null));
    const requests = createBoundedStorageFetch(Date.now() - 1, base);

    await expect(requests.fetch(URL)).rejects.toThrow(new Error(COMPANY_DELETION_ATTEMPT_EXPIRED));
    requests.close();

    expect(base).not.toHaveBeenCalled();
    expect(requests.allRequestsAnswered()).toBe(true);
  });

  it("counts a network failure as unanswered", async () => {
    const base = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);

    await expect(requests.fetch(URL)).rejects.toThrow("fetch failed");
    requests.close();

    expect(requests.allRequestsAnswered()).toBe(false);
  });

  it("keeps the caller's own signal working alongside the budget", async () => {
    const base = silentFetch();
    const requests = createBoundedStorageFetch(Date.now() + BUDGET_MS, base);
    const caller = new AbortController();

    const pending = requests.fetch(URL, { signal: caller.signal });
    caller.abort();
    await expect(pending).rejects.toThrow();
    requests.close();

    expect(requests.allRequestsAnswered()).toBe(false);
  });
});
