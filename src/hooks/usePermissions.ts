import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useAuth } from "@/auth/AuthProvider";
import { supabase } from "@/integrations/supabase/client";
import type { AppRole } from "@/integrations/supabase/database.types";
import { isPermissionCode, type PermissionCode } from "@/lib/permissions";

export function useMyRoles() {
  const { user } = useAuth();

  return useQuery({
    queryKey: ["my-roles", user?.id],
    enabled: Boolean(user?.id),
    queryFn: async (): Promise<AppRole[]> => {
      if (!user) return [];

      const { data, error } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", user.id);

      if (error) throw error;
      return data.map(({ role }) => role);
    },
    staleTime: 5 * 60 * 1000,
  });
}

/**
 * يقرأ أدوار المستخدم وصلاحياته، ويعرض حقل `isPending` وإجراء إعادة محاولة يعيد تحميل الاستعلام الفاشل فقط.
 *
 * `isPending` stays true until every required lookup has settled with a result
 * or an error: the roles query, plus the permissions query when the roles are
 * a non-empty non-admin list. It is also true while a first read is paused,
 * which is why `isLoading` alone was not enough — a paused read is not fetching,
 * so `isLoading` is false and callers could decide access before the roles
 * were known. A signed-out user has no required lookup, so `isPending` is
 * false for them.
 *
 * Retrying a read never changes financial state; it exists so a failed role or
 * permission lookup can resolve before the caller decides access.
 */
export function usePermissions() {
  const { user } = useAuth();
  const rolesQuery = useMyRoles();
  const roles = rolesQuery.data ?? [];
  const isAdmin = roles.includes("admin");
  const permissionsRequired = rolesQuery.isSuccess && roles.length > 0 && !isAdmin;

  const permissionsQuery = useQuery({
    queryKey: ["my-permissions", [...roles].sort()],
    enabled: permissionsRequired,
    queryFn: async (): Promise<PermissionCode[]> => {
      const { data, error } = await supabase
        .from("role_permissions")
        .select("permission_code")
        .in("role", roles);

      if (error) throw error;
      return data.map(({ permission_code }) => permission_code).filter(isPermissionCode);
    },
    staleTime: 5 * 60 * 1000,
  });

  const permissionSet = useMemo(
    () => new Set<PermissionCode>(permissionsQuery.data ?? []),
    [permissionsQuery.data],
  );

  /**
   * يعيد تحميل استعلام الأدوار إن فشل، وإلا استعلام الصلاحيات إن فشل، وإلا يكتفي بوعد محلول.
   */
  const retry = async () => {
    if (rolesQuery.error) {
      await rolesQuery.refetch();
      return;
    }
    if (permissionsQuery.error) {
      await permissionsQuery.refetch();
    }
  };

  return {
    roles,
    isAdmin,
    // Any non-tenant role counts as staff (admin, accountant, collector, readonly).
    isStaff: roles.some((role) => role !== "tenant"),
    can: (code: PermissionCode) => isAdmin || permissionSet.has(code),
    canAny: (codes: readonly PermissionCode[]) =>
      isAdmin || codes.some((code) => permissionSet.has(code)),
    isLoading: rolesQuery.isLoading || (!isAdmin && permissionsQuery.isLoading),
    isPending:
      (Boolean(user?.id) && rolesQuery.isPending) ||
      (permissionsRequired && permissionsQuery.isPending),
    error: rolesQuery.error ?? permissionsQuery.error,
    retry,
  };
}
