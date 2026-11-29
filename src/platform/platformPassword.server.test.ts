/**
 * التحقق من كلمة مرور مشرف المنصة عبر عميل مؤقت، والتمييز بين كلمة المرور الخاطئة وأخطاء GoTrue.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: mocks.createClient,
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { auth: { admin: {} } },
}));

import { verifyPlatformAdminPassword } from "./platformPassword.server";

describe("verifyPlatformAdminPassword", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");

    mocks.signInWithPassword.mockResolvedValue({
      data: { session: { access_token: "temp-token" } },
      error: null,
    });
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.createClient.mockReturnValue({
      auth: {
        signInWithPassword: mocks.signInWithPassword,
        signOut: mocks.signOut,
      },
    });
  });

  it("creates a non-persisting throwaway client and revokes its session on success", async () => {
    const ok = await verifyPlatformAdminPassword("admin@ijary.app", "correct-password");

    expect(ok).toBe(true);
    expect(mocks.createClient).toHaveBeenCalledWith(
      "https://supabase.example.test",
      "publishable-key",
      {
        auth: { persistSession: false, autoRefreshToken: false },
      },
    );
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("returns false without calling signOut on status 400 or invalid_credentials code", async () => {
    mocks.signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: { message: "Invalid login credentials", status: 400 },
    });
    await expect(verifyPlatformAdminPassword("admin@ijary.app", "wrong")).resolves.toBe(false);
    expect(mocks.signOut).not.toHaveBeenCalled();

    mocks.signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: { message: "Invalid login credentials", code: "invalid_credentials" },
    });
    await expect(verifyPlatformAdminPassword("admin@ijary.app", "wrong")).resolves.toBe(false);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("throws on non-credential GoTrue errors", async () => {
    mocks.signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: { message: "GoTrue unavailable", status: 500 },
    });

    await expect(verifyPlatformAdminPassword("admin@ijary.app", "anything")).rejects.toThrow(
      "GoTrue unavailable",
    );
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});
