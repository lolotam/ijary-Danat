import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listFactors: vi.fn(),
  deleteFactor: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    auth: {
      admin: {
        mfa: {
          listFactors: mocks.listFactors,
          deleteFactor: mocks.deleteFactor,
        },
      },
    },
    from: mocks.from,
  },
}));

import {
  consumePlatformRecoveryCode,
  deleteAllAuthFactors,
  deleteAllPlatformRecoveryCodes,
  isActivePlatformAdmin,
  replacePlatformRecoveryCodes,
  restorePlatformRecoveryCode,
} from "./mfaFactorsAdmin.server";

const USER_ID = "11111111-1111-4111-8111-111111111111";

describe("mfaFactorsAdmin.server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists and deletes every auth factor for the user", async () => {
    mocks.listFactors.mockResolvedValue({
      data: { factors: [{ id: "factor-1" }, { id: "factor-2" }] },
      error: null,
    });
    mocks.deleteFactor.mockResolvedValue({ data: { id: "factor-1" }, error: null });

    await deleteAllAuthFactors(USER_ID);

    expect(mocks.listFactors).toHaveBeenCalledWith({ userId: USER_ID });
    expect(mocks.deleteFactor).toHaveBeenCalledTimes(2);
    expect(mocks.deleteFactor).toHaveBeenNthCalledWith(1, { userId: USER_ID, id: "factor-1" });
    expect(mocks.deleteFactor).toHaveBeenNthCalledWith(2, { userId: USER_ID, id: "factor-2" });
  });

  it("throws when listing or deleting an auth factor fails", async () => {
    mocks.listFactors.mockResolvedValue({ data: null, error: { message: "list failed" } });
    await expect(deleteAllAuthFactors(USER_ID)).rejects.toThrow("list failed");

    mocks.listFactors.mockResolvedValue({
      data: { factors: [{ id: "factor-1" }] },
      error: null,
    });
    mocks.deleteFactor.mockResolvedValue({ data: null, error: { message: "delete failed" } });
    await expect(deleteAllAuthFactors(USER_ID)).rejects.toThrow("delete failed");
  });

  it("replaces platform recovery codes by deleting previous rows then inserting new hashes", async () => {
    const deleteEq = vi.fn().mockResolvedValue({ error: null });
    const insert = vi.fn().mockResolvedValue({ error: null });
    mocks.from.mockReturnValue({
      delete: () => ({ eq: deleteEq }),
      insert,
    });

    await replacePlatformRecoveryCodes(USER_ID, ["hash-1", "hash-2"]);

    expect(mocks.from).toHaveBeenCalledWith("platform_mfa_recovery_codes");
    expect(deleteEq).toHaveBeenCalledWith("user_id", USER_ID);
    expect(insert).toHaveBeenCalledWith([
      { user_id: USER_ID, code_hash: "hash-1" },
      { user_id: USER_ID, code_hash: "hash-2" },
    ]);
    expect(deleteEq.mock.invocationCallOrder[0]).toBeLessThan(insert.mock.invocationCallOrder[0]);
  });

  it("consumes a platform recovery code atomically and supports restoring or deleting codes", async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: { id: "row-1" }, error: null });
    const restoreEq = vi.fn().mockResolvedValue({ error: null });
    const deleteEq = vi.fn().mockResolvedValue({ error: null });

    mocks.from.mockReturnValue({
      update: (values: { used_at: string | null }) => {
        if (values.used_at === null) {
          return { eq: restoreEq };
        }
        return {
          eq: () => ({
            eq: () => ({
              is: () => ({
                select: () => ({ maybeSingle }),
              }),
            }),
          }),
        };
      },
      delete: () => ({ eq: deleteEq }),
    });

    await expect(consumePlatformRecoveryCode(USER_ID, "hash-1")).resolves.toBe("row-1");
    await restorePlatformRecoveryCode("row-1");
    expect(restoreEq).toHaveBeenCalledWith("id", "row-1");

    await deleteAllPlatformRecoveryCodes(USER_ID);
    expect(deleteEq).toHaveBeenCalledWith("user_id", USER_ID);
  });

  it("checks active platform admin membership", async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: { user_id: USER_ID }, error: null });
    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => ({
          eq: () => ({ maybeSingle }),
        }),
      }),
    });

    await expect(isActivePlatformAdmin(USER_ID)).resolves.toBe(true);
  });
});
