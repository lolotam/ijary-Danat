import { randomUUID } from "node:crypto";

import {
  buildScopedInsert,
  makeTarget,
  type CompanyTableTarget,
  type SeededCompanyIds,
} from "@/db/isolation/seedGraphHelpers";

/**
 * يبني أهداف مصفوفة العزل لجداول الهوية والصلاحيات: الأدوار، والمستخدمون، ومحاولات الدخول.
 *
 * These tables change together — a company owns its roles and its users hold
 * them — so they live in one builder instead of growing the main list of
 * company tables.
 */
export function buildIdentityMatrixTargets(
  adminId: string,
  ids: SeededCompanyIds,
): CompanyTableTarget[] {
  return [
    makeTarget(
      "custom_role_permissions",
      "id",
      ids.crPermId,
      "permission_code",
      ids.permCode,
      () => ({
        values: { custom_role_id: ids.customRoleId, permission_code: ids.permCode },
      }),
    ),
    makeTarget("custom_roles", "id", ids.customRoleId, "description", "mutated", (t) => ({
      values: { code: `cr-x-${t}`, name_ar: t, name_en: t },
    })),
    {
      table: "failed_login_attempts",
      whereSql: "scope = 'identifier' and identifier_key = $1",
      whereParams: [ids.failedAttemptKey],
      updateSetSql: "attempts = 99",
      updateParams: [ids.failedAttemptKey],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "failed_login_attempts", foreignCid, {
          company_id: foreignCid,
          scope: "identifier",
          identifier_key: `fail-x-${randomUUID().slice(0, 8)}`,
          client_ip: "127.0.0.1",
          window_start: ids.failedAttemptWindow,
        }),
    },
    makeTarget("profiles", "id", adminId, "display_name", "mutated", (t) => ({
      values: { id: randomUUID(), username: `prof_x_${t}`, display_name: t },
    })),
    makeTarget("role_permissions", "id", ids.rolePermId, "permission_code", ids.rpPermCode, () => ({
      values: { role: "tenant", permission_code: ids.permCode },
      casts: { role: "public.app_role" },
    })),
    makeTarget(
      "user_custom_roles",
      "id",
      ids.userCustomRoleId,
      "created_at",
      "2026-01-01T00:00:00Z",
      () => ({
        values: { user_id: adminId, custom_role_id: ids.customRoleId },
      }),
    ),
    makeTarget("user_roles", "id", ids.userRoleId, "created_at", "2026-01-01T00:00:00Z", () => ({
      values: { user_id: adminId, role: "collector" },
      casts: { role: "public.app_role" },
    })),
    makeTarget(
      "user_tenants",
      "id",
      ids.userTenantId,
      "created_at",
      "2026-01-01T00:00:00Z",
      () => ({
        values: { user_id: adminId, tenant_id: ids.tenantId },
      }),
    ),
  ];
}
