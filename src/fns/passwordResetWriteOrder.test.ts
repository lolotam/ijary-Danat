import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@supabase/supabase-js", async () =>
  (await import("./passwordReset.testkit")).supabaseJsModule(),
);
vi.mock("@tanstack/react-start", async () =>
  (await import("./passwordReset.testkit")).serverFnModule(),
);
vi.mock("@/company/companyClient.server", async () =>
  (await import("./passwordReset.testkit")).companyClientModule(),
);
vi.mock("@/company/requestCompany.server", async () =>
  (await import("./passwordReset.testkit")).requestCompanyModule(),
);
vi.mock("@/platform/authAdmin.server", async () =>
  (await import("./passwordReset.testkit")).authAdminModule(),
);
vi.mock("@/fns/loginAudit", async () =>
  (await import("./passwordReset.testkit")).loginAuditModule(),
);

import { changeOwnPassword, confirmPasswordReset } from "./passwordReset";
import {
  RESET_COMPANY,
  RESET_USER,
  resetBoundary,
  resetFixtures,
  resetState,
} from "./passwordReset.testkit";

/**
 * ترتيب الكتابة في مسار الرابط والتغيير بعد الدخول (D7): الحجز قبل التحقق من كلمة المرور
 * الحالية، والتصريح المتأخر المربوط بالمحاولة.
 */

/** شكل دالة الخادم الوهمية كما تُستدعى هنا. */
type ServerFn = {
  context: unknown;
  (data: unknown): Promise<unknown>;
};

const confirmReset = confirmPasswordReset as unknown as ServerFn;
const changeOwn = changeOwnPassword as unknown as ServerFn;

const RAW_TOKEN = "raw-reset-token-value";
const NEW_PASSWORD = "NewPassw0rd!";
const TOKEN_ID = "44444444-4444-4444-8444-444444444444";

/**
 * يضع رابط استعادة صالحاً للمستخدم في شركة الطلب.
 */
function stageToken() {
  resetState.tokens.push({
    id: TOKEN_ID,
    company_id: RESET_COMPANY.id,
    user_id: RESET_USER.id,
    token_hash: createHash("sha256").update(RAW_TOKEN).digest("hex"),
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    used_at: null,
  });
}

beforeEach(() => {
  resetFixtures();
});

describe("changing the signed-in password under the reservation", () => {
  it("reserves before checking the current password", async () => {
    resetState.inflight.set(RESET_USER.id, "recovery-attempt");
    changeOwn.context = { userId: RESET_USER.id, supabase: {} };

    const result = await changeOwn({ currentPassword: "OldPassw0rd!", password: NEW_PASSWORD });

    expect(result).toEqual({ ok: false, error: "PASSWORD_WRITE_BUSY" });
    expect(resetBoundary.signInWithPassword).not.toHaveBeenCalled();
    expect(resetBoundary.recordFailedLoginAttempt).not.toHaveBeenCalled();
  });

  it("releases its own reservation when the current password is wrong", async () => {
    changeOwn.context = { userId: RESET_USER.id, supabase: {} };

    const result = await changeOwn({ currentPassword: "WrongPassw0rd!", password: NEW_PASSWORD });

    expect(result).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
    expect(resetState.calls).toEqual(["reserve_password_write", "release_password_reset_inflight"]);
    expect(resetState.inflight.size).toBe(0);
    expect(resetBoundary.updateAuthUserById).not.toHaveBeenCalled();
  });

  it("answers busy and writes nothing when the reservation is lost before the permit", async () => {
    resetState.profiles[0].must_change_password = true;
    resetState.beforePermit = () => resetState.inflight.set(RESET_USER.id, "newer-attempt");
    changeOwn.context = { userId: RESET_USER.id, supabase: {} };

    const result = await changeOwn({ password: NEW_PASSWORD });

    expect(result).toEqual({ ok: false, error: "PASSWORD_WRITE_BUSY" });
    expect(resetBoundary.updateAuthUserById).not.toHaveBeenCalled();
    expect(resetState.inflight.get(RESET_USER.id)).toBe("newer-attempt");
    expect(resetState.profiles[0].must_change_password).toBe(true);
  });
});

describe("confirming a link under the late permit", () => {
  it("writes nothing and keeps the link spent when a newer attempt took the reservation", async () => {
    stageToken();
    resetState.beforePermit = () => resetState.inflight.set(RESET_USER.id, "newer-attempt");

    const result = await confirmReset({ token: RAW_TOKEN, password: NEW_PASSWORD });

    expect(result).toEqual({ ok: false, error: "RESET_HELD" });
    expect(resetBoundary.updateAuthUserById).not.toHaveBeenCalled();
    // The reopen is refused for an attempt that no longer owns the
    // reservation, and the newer attempt's reservation is left alone.
    expect(resetState.tokens[0].used_at).not.toBeNull();
    expect(resetState.inflight.get(RESET_USER.id)).toBe("newer-attempt");
  });

  it("keeps a newer forced change when the finalize no longer owns the reservation", async () => {
    stageToken();
    resetBoundary.updateAuthUserById.mockImplementationOnce(async () => {
      // A super admin reset reserves after this attempt's reservation
      // expired and sets the flag again while GoTrue is still answering.
      resetState.inflight.set(RESET_USER.id, "admin-reset-attempt");
      resetState.profiles[0].must_change_password = true;
      return { data: { user: {} }, error: null };
    });

    const result = await confirmReset({ token: RAW_TOKEN, password: NEW_PASSWORD });

    expect(result).toEqual({ ok: true, portalAccount: false });
    expect(resetState.profiles[0].must_change_password).toBe(true);
    expect(resetState.revokedFor).toEqual([RESET_USER.id]);
  });
});
