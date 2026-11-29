import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  return {
    createClient: vi.fn(),
    getRequest: vi.fn(),
    requirePlatformAdmin: vi.fn(),
    getUserById: vi.fn(),
    updateUserById: vi.fn(),
    rpc: vi.fn(),
    adminFrom: vi.fn(),
    auditInsert: vi.fn(),
    signInWithPassword: vi.fn(),
    throwawaySignOut: vi.fn(),
  };
});

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validator: ((data: unknown) => unknown) | null = null;
    return {
      inputValidator: (v: (data: unknown) => unknown) => {
        validator = v;
        return {
          handler: (handler: (input: { data: unknown }) => Promise<unknown>) => {
            return async (options: { data: unknown }) =>
              handler({ data: validator ? validator(options?.data) : options?.data });
          },
        };
      },
    };
  },
}));

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: mocks.getRequest,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: mocks.createClient,
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    auth: {
      admin: {
        getUserById: mocks.getUserById,
        updateUserById: mocks.updateUserById,
      },
    },
    rpc: mocks.rpc,
    from: mocks.adminFrom,
  },
}));

vi.mock("@/platform/requirePlatformAdmin.server", () => ({
  PLATFORM_ADMIN_REQUIRED: "PLATFORM_ADMIN_REQUIRED",
  requirePlatformAdmin: mocks.requirePlatformAdmin,
}));

import { changePlatformAdminPassword } from "./platformPasswordFns";

/** معرّف محاولة الكتابة الذي يعيده الحجز الوهمي. */
const ATTEMPT_ID = "99999999-9999-4999-8999-999999999999";

/**
 * أسماء دوال RPC التي استُدعيت بالترتيب.
 */
function rpcNames(): string[] {
  return mocks.rpc.mock.calls.map(([name]) => name as string);
}

/** يبني رمز JWT اختباري بالحمولة المعطاة. */
function makeJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `header.${encoded}.signature`;
}

/** يضبط ترويسة التفويض في الطلب الوهمي. */
function stubBearerRequest(token: string | null) {
  mocks.getRequest.mockReturnValue({
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "authorization" && token ? `Bearer ${token}` : null,
    },
  });
}

describe("changePlatformAdminPassword", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");

    mocks.requirePlatformAdmin.mockResolvedValue({
      userId: "11111111-1111-4111-8111-111111111111",
    });
    mocks.getUserById.mockResolvedValue({
      data: { user: { id: "11111111-1111-4111-8111-111111111111", email: "admin@ijary.app" } },
      error: null,
    });
    mocks.updateUserById.mockResolvedValue({ data: { user: {} }, error: null });
    mocks.rpc.mockImplementation(async (name: string) =>
      name === "reserve_platform_password_write"
        ? { data: ATTEMPT_ID, error: null }
        : { data: true, error: null },
    );
    mocks.auditInsert.mockResolvedValue({ error: null });
    mocks.adminFrom.mockImplementation((table: string) => {
      if (table === "platform_audit_log") {
        return { insert: mocks.auditInsert };
      }
      return {};
    });

    mocks.signInWithPassword.mockResolvedValue({
      data: { session: { access_token: "temp-token" } },
      error: null,
    });
    mocks.throwawaySignOut.mockResolvedValue({ error: null });
    mocks.createClient.mockReturnValue({
      auth: {
        signInWithPassword: mocks.signInWithPassword,
        signOut: mocks.throwawaySignOut,
      },
    });
  });

  it("refuses callers who are not platform admins", async () => {
    stubBearerRequest(makeJwt({ sub: "11111111-1111-4111-8111-111111111111", aal: "aal2" }));
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("PLATFORM_ADMIN_REQUIRED"));

    await expect(
      changePlatformAdminPassword({
        data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
      }),
    ).rejects.toThrow("PLATFORM_ADMIN_REQUIRED");

    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("refuses support-session bearers with SUPPORT_SESSION_FORBIDDEN", async () => {
    const supportToken = makeJwt({
      sub: "11111111-1111-4111-8111-111111111111",
      aal: "aal2",
      impersonator: "99999999-9999-4999-8999-999999999999",
    });
    stubBearerRequest(supportToken);

    await expect(
      changePlatformAdminPassword({
        data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
      }),
    ).rejects.toThrow("SUPPORT_SESSION_FORBIDDEN");

    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("returns wrong_password, writes failed audit, and does not update on wrong current password", async () => {
    const adminId = "22222222-2222-4222-8222-222222222222";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    mocks.signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: { message: "Invalid login credentials", status: 400, code: "invalid_credentials" },
    });

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "wrong-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: false, reason: "wrong_password" });
    expect(mocks.updateUserById).not.toHaveBeenCalled();
    // The check runs under the reservation, which a refusal gives back.
    expect(rpcNames()).toEqual([
      "reserve_platform_password_write",
      "release_platform_password_reset_inflight",
    ]);
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.password_change_failed",
        entity: "platform_admin",
        entity_id: adminId,
        actor_id: adminId,
        after: { reason: "wrong_password" },
      }),
    );
    const auditJson = JSON.stringify(mocks.auditInsert.mock.calls);
    expect(auditJson).not.toContain("wrong-password-1");
    expect(auditJson).not.toContain("new-password-2");
  });

  it("rate limits after 5 wrong current password attempts", async () => {
    const adminId = "33333333-3333-4333-8333-333333333333";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    mocks.signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { message: "Invalid login credentials", status: 400, code: "invalid_credentials" },
    });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        changePlatformAdminPassword({
          data: { currentPassword: "wrong-password-1", newPassword: "new-password-2" },
        }),
      ).resolves.toEqual({ ok: false, reason: "wrong_password" });
    }

    await expect(
      changePlatformAdminPassword({
        data: { currentPassword: "wrong-password-1", newPassword: "new-password-2" },
      }),
    ).resolves.toEqual({ ok: false, reason: "rate_limited" });
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("updates password without email, revokes sessions, and audits without password", async () => {
    const adminId = "44444444-4444-4444-8444-444444444444";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: true, sessionsRevoked: true });
    expect(mocks.throwawaySignOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mocks.updateUserById).toHaveBeenCalledTimes(1);
    const [calledUserId, updatePayload] = mocks.updateUserById.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(calledUserId).toBe(adminId);
    expect(updatePayload).toEqual({ password: "new-password-2" });
    expect("email" in updatePayload).toBe(false);

    expect(rpcNames()).toEqual([
      "reserve_platform_password_write",
      "issue_platform_password_write_permit",
      "finalize_platform_password_reset",
      "revoke_user_sessions",
    ]);
    expect(mocks.rpc).toHaveBeenCalledWith("finalize_platform_password_reset", {
      p_user_id: adminId,
      p_attempt_id: ATTEMPT_ID,
    });
    expect(mocks.rpc).toHaveBeenCalledWith("revoke_user_sessions", { _user_id: adminId });
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.password_changed",
        entity: "platform_admin",
        entity_id: adminId,
        actor_id: adminId,
        after: { sessionsRevoked: true },
      }),
    );
    const auditJson = JSON.stringify(mocks.auditInsert.mock.calls);
    expect(auditJson).not.toContain("old-password-1");
    expect(auditJson).not.toContain("new-password-2");
  });

  it("revokes sessions before the audit row and returns sessionsRevoked: false when revocation fails", async () => {
    const adminId = "66666666-6666-4666-8666-666666666666";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "reserve_platform_password_write") return { data: ATTEMPT_ID, error: null };
      if (name === "revoke_user_sessions") {
        return { data: null, error: { message: "rpc unavailable" } };
      }
      return { data: true, error: null };
    });

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: true, sessionsRevoked: false });
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.password_changed",
        entity: "platform_admin",
        entity_id: adminId,
        actor_id: adminId,
        after: { sessionsRevoked: false },
      }),
    );
    const auditOrder = mocks.auditInsert.mock.invocationCallOrder[0];
    const revokeOrder =
      mocks.rpc.mock.invocationCallOrder[rpcNames().indexOf("revoke_user_sessions")];
    expect(revokeOrder).toBeLessThan(auditOrder);
    // Open reset codes were already closed by the finalize before the sweep.
    expect(rpcNames()).toContain("finalize_platform_password_reset");
    expect(errorSpy).toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("old-password-1");
    expect(logged).not.toContain("new-password-2");
    errorSpy.mockRestore();
  });

  it("still signs out and answers success when the audit write fails after the change", async () => {
    const adminId = "77777777-7777-4777-8777-777777777777";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.auditInsert.mockResolvedValue({ error: { message: "audit table unavailable" } });

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: true, sessionsRevoked: true });
    expect(mocks.rpc).toHaveBeenCalledWith("revoke_user_sessions", { _user_id: adminId });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("PLATFORM_AUDIT_FAILED");
    expect(logged).not.toContain("audit table unavailable");
    errorSpy.mockRestore();
  });

  it("answers busy while a recovery of the same admin is in flight, without writing", async () => {
    const adminId = "88888888-8888-4888-8888-888888888888";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    mocks.rpc.mockResolvedValue({ data: null, error: null });

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: false, reason: "busy" });
    // Reserved before the current password is checked: no sign-in either.
    expect(mocks.signInWithPassword).not.toHaveBeenCalled();
    expect(mocks.updateUserById).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it("answers busy and writes nothing when the permit is refused after the check", async () => {
    const adminId = "88888888-8888-4888-8888-888888888888";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "reserve_platform_password_write") return { data: ATTEMPT_ID, error: null };
      if (name === "issue_platform_password_write_permit") return { data: false, error: null };
      return { data: true, error: null };
    });

    const result = await changePlatformAdminPassword({
      data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
    });

    expect(result).toEqual({ ok: false, reason: "busy" });
    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });

  it("throws on non-credential GoTrue errors without writing password_change_failed", async () => {
    const adminId = "77777777-7777-4777-8777-777777777777";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    mocks.signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: { message: "GoTrue upstream error", status: 503 },
    });

    await expect(
      changePlatformAdminPassword({
        data: { currentPassword: "old-password-1", newPassword: "new-password-2" },
      }),
    ).rejects.toThrow("GoTrue upstream error");

    expect(mocks.auditInsert).not.toHaveBeenCalled();
    expect(mocks.updateUserById).not.toHaveBeenCalled();
    expect(rpcNames()).toEqual([
      "reserve_platform_password_write",
      "release_platform_password_reset_inflight",
    ]);
  });

  it("rejects when newPassword equals currentPassword", async () => {
    const adminId = "55555555-5555-4555-8555-555555555555";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));

    await expect(
      changePlatformAdminPassword({
        data: { currentPassword: "same-password-1", newPassword: "same-password-1" },
      }),
    ).rejects.toThrow(/New password must differ/);

    expect(mocks.updateUserById).not.toHaveBeenCalled();
  });
});
