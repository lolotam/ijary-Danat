import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueueJobMock = vi.fn().mockResolvedValue({ jobId: "job-1" });
vi.mock("@/jobs/enqueue", () => ({
  enqueueJob: (...args: unknown[]) => enqueueJobMock(...args),
}));

import {
  enableEvolutionProviderIfFree,
  queueHistorySyncAfterPairing,
} from "@/fns/evolutionSessionOpened.server";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";

/** قاعدة بيانات مزيّفة تجيب عن قراءة المزوّدين المفعّلين وتسجّل التحديثات. */
function fakeDb(enabledOthers: string[]) {
  const updates: Array<{ values: Record<string, unknown>; filters: Array<[string, unknown]> }> = [];
  const db = {
    from: () => {
      const filters: Array<[string, unknown]> = [];
      let values: Record<string, unknown> | null = null;
      const chain: any = {
        select: () => chain,
        update: (next: Record<string, unknown>) => {
          values = next;
          return chain;
        },
        eq: (column: string, value: unknown) => {
          filters.push([column, value]);
          return chain;
        },
        in: () => chain,
        then: (resolve: (result: unknown) => void) => {
          if (values) {
            updates.push({ values, filters });
            resolve({ error: null });
          } else {
            resolve({ data: enabledOthers.map((provider) => ({ provider })), error: null });
          }
        },
      };
      return chain;
    },
  };
  return { db: db as never, updates };
}

describe("enableEvolutionProviderIfFree", () => {
  it("turns evolution_api on when no other WhatsApp provider is enabled", async () => {
    const { db, updates } = fakeDb([]);

    await enableEvolutionProviderIfFree(db, COMPANY_ID);

    expect(updates).toEqual([
      {
        values: { is_enabled: true },
        filters: [
          ["company_id", COMPANY_ID],
          ["provider", "evolution_api"],
          ["is_enabled", false],
        ],
      },
    ]);
  });

  it("leaves the company's own WhatsApp provider choice alone", async () => {
    const { db, updates } = fakeDb(["whatsapp_cloud_api"]);

    await enableEvolutionProviderIfFree(db, COMPANY_ID);

    expect(updates).toEqual([]);
  });
});

describe("queueHistorySyncAfterPairing", () => {
  beforeEach(() => enqueueJobMock.mockClear());

  it("two open events in the same minute share one dedupe key", async () => {
    const { db } = fakeDb([]);

    await queueHistorySyncAfterPairing(db, CONNECTION_ID, new Date("2026-11-29T10:15:05Z"));
    await queueHistorySyncAfterPairing(db, CONNECTION_ID, new Date("2026-11-29T10:15:50Z"));

    const keys = enqueueJobMock.mock.calls.map((call) => call[3].dedupeKey);
    expect(keys).toEqual([
      `whatsapp.history.sync:${CONNECTION_ID}:paired:2026-11-29T10:15`,
      `whatsapp.history.sync:${CONNECTION_ID}:paired:2026-11-29T10:15`,
    ]);
    expect(enqueueJobMock.mock.calls[0][1]).toBe("whatsapp.history.sync");
    expect(enqueueJobMock.mock.calls[0][2]).toEqual({ connectionId: CONNECTION_ID });
  });
});
