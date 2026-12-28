import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const serverFunction = Object.assign(
    (data: unknown) => serverFunction.handler({ data, context: serverFunction.context }),
    {
      context: null as unknown,
      handler: null as unknown as (input: { data: unknown; context: unknown }) => Promise<unknown>,
    },
  );
  return {
    serverFunction,
    from: vi.fn(),
    adminRpc: vi.fn(),
    userRpc: vi.fn(),
  };
});

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const builder = {
      handler: (handler: typeof mocks.serverFunction.handler) => {
        mocks.serverFunction.handler = handler;
        return mocks.serverFunction;
      },
    };
    return {
      middleware: () => ({ inputValidator: () => builder, validator: () => builder }),
    };
  },
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.adminRpc },
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: () => ({ from: mocks.from, rpc: mocks.adminRpc }),
}));

vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: "11111111-1111-4111-8111-111111111111",
    slug: "danat",
    status: "active",
    host: "danat.localhost",
  }),
}));

import { COMPANY_OWNER_PROTECTED } from "@/lib/companyOwnerProtection";
import { revokeUserRole } from "./revokeUserRole";

const USER = "11111111-1111-1111-1111-111111111111";
const ADMIN = "22222222-2222-2222-2222-222222222222";

type RpcResult = { data: unknown; error: { code?: string; message: string } | null };

/**
 * يستدعي دالة الخادم `revokeUserRole` بسياق مستخدم مصادق ومحاكاة `context.supabase.rpc`.
 *
 * يتحقق هذا الإعداد من أن المسار يتحقق من الصلاحية `users.delete` ثم ينفّذ RPC واحدة
 * ضمن جلسة `authenticated` بدلاً من كتابات منفصلة عبر عميل الخادم المميز.
 */
function callRevoke(
  role: string,
  options: {
    hasPermission?: boolean;
    callerId?: string;
    rpcResult?: RpcResult;
  } = {},
) {
  const {
    hasPermission = true,
    callerId = ADMIN,
    rpcResult = {
      data: { revoked: true, clearedTenantLink: false, removedAssignments: 0 },
      error: null,
    },
  } = options;

  mocks.userRpc.mockReset().mockImplementation(async (name: string) => {
    if (name === "has_permission") {
      return { data: hasPermission, error: null };
    }
    if (name === "revoke_user_role") {
      return rpcResult;
    }
    return { data: null, error: null };
  });

  const fn = revokeUserRole as unknown as typeof mocks.serverFunction;
  fn.context = {
    supabase: { rpc: mocks.userRpc },
    userId: callerId,
  };
  return fn({ userId: USER, role });
}

/**
 * يعيد قائمة استدعاءات `revoke_user_role` على عميل المستخدم للتحقق من عدم وجود إعادة تلقائية.
 */
function revokeCalls() {
  return mocks.userRpc.mock.calls.filter(([name]) => name === "revoke_user_role");
}

describe("revokeUserRole", () => {
  beforeEach(() => {
    mocks.from.mockReset();
    mocks.adminRpc.mockReset().mockResolvedValue({ data: null, error: null });
    mocks.userRpc.mockReset();
  });

  it("checks users.delete then delegates tenant revocation to one authenticated RPC with no direct writes", async () => {
    const payload = { revoked: true, clearedTenantLink: true, removedAssignments: 1 };
    await expect(
      callRevoke("tenant", { rpcResult: { data: payload, error: null } }),
    ).resolves.toEqual(payload);

    expect(mocks.userRpc).toHaveBeenCalledWith("has_permission", {
      _user_id: ADMIN,
      _code: "users.delete",
    });
    expect(revokeCalls()).toEqual([["revoke_user_role", { p_user_id: USER, p_role: "tenant" }]]);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("preserves clearedTenantLink: false when the RPC reports tenant_id was already null", async () => {
    const payload = { revoked: true, clearedTenantLink: false, removedAssignments: 0 };
    await expect(
      callRevoke("tenant", { rpcResult: { data: payload, error: null } }),
    ).resolves.toEqual(payload);
    expect(revokeCalls()).toHaveLength(1);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("leaves tenant links untouched in the RPC contract when revoking a managerial role", async () => {
    const payload = { revoked: true, clearedTenantLink: false, removedAssignments: 0 };
    await expect(
      callRevoke("accountant", { rpcResult: { data: payload, error: null } }),
    ).resolves.toEqual(payload);
    expect(revokeCalls()).toEqual([
      ["revoke_user_role", { p_user_id: USER, p_role: "accountant" }],
    ]);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("preserves the role-not-found error message from the RPC", async () => {
    await expect(
      callRevoke("tenant", {
        rpcResult: {
          data: null,
          error: { message: "Role assignment was not found or cannot be revoked." },
        },
      }),
    ).rejects.toThrow(/not found/i);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("preserves COMPANY_OWNER_PROTECTED when the RPC rejects revoking the primary owner's role", async () => {
    await expect(
      callRevoke("tenant", {
        rpcResult: {
          data: null,
          error: { code: "42501", message: COMPANY_OWNER_PROTECTED },
        },
      }),
    ).rejects.toThrow(COMPANY_OWNER_PROTECTED);
    expect(revokeCalls()).toHaveLength(1);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("allows the primary owner to revoke their own tenant role via the single RPC", async () => {
    const payload = { revoked: true, clearedTenantLink: true, removedAssignments: 1 };
    await expect(
      callRevoke("tenant", { callerId: USER, rpcResult: { data: payload, error: null } }),
    ).resolves.toEqual(payload);
    expect(revokeCalls()).toEqual([["revoke_user_role", { p_user_id: USER, p_role: "tenant" }]]);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("maps SQLSTATE 55P03 lock conflict to USER_ROLE_BUSY without retrying", async () => {
    await expect(
      callRevoke("tenant", {
        rpcResult: {
          data: null,
          error: { code: "55P03", message: 'could not obtain lock on row in relation "profiles"' },
        },
      }),
    ).rejects.toThrow("USER_ROLE_BUSY");
    expect(revokeCalls()).toHaveLength(1);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("rejects a non-admin with an Error (not a Response) before calling revoke_user_role", async () => {
    const error = await callRevoke("tenant", { hasPermission: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(Response);
    expect(revokeCalls()).toHaveLength(0);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });
});
