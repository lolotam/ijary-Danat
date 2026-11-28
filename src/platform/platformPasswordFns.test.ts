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
    mocks.rpc.mockResolvedValue({ data: null, error: null });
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
    expect(mocks.rpc).not.toHaveBeenCalled();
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

    expect(mocks.rpc).toHaveBeenCalledWith("revoke_user_sessions", { _user_id: adminId });
    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "platform_admin.password_changed",
        entity: "platform_admin",
        entity_id: adminId,
        actor_id: adminId,
        after: { sessionsRevoked: "pending" },
      }),
    );
    const auditJson = JSON.stringify(mocks.auditInsert.mock.calls);
    expect(auditJson).not.toContain("old-password-1");
    expect(auditJson).not.toContain("new-password-2");
  });

  it("writes audit row before revoking sessions and returns sessionsRevoked: false when revocation fails", async () => {
    const adminId = "66666666-6666-4666-8666-666666666666";
    mocks.requirePlatformAdmin.mockResolvedValue({ userId: adminId });
    stubBearerRequest(makeJwt({ sub: adminId, aal: "aal2" }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: "rpc unavailable" } });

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
        after: { sessionsRevoked: "pending" },
      }),
    );
    const auditOrder = mocks.auditInsert.mock.invocationCallOrder[0];
    const rpcOrder = mocks.rpc.mock.invocationCallOrder[0];
    expect(auditOrder).toBeLessThan(rpcOrder);
    expect(errorSpy).toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("old-password-1");
    expect(logged).not.toContain("new-password-2");
    errorSpy.mockRestore();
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
