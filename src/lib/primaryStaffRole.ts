import type { AppRole } from "@/integrations/supabase/database.types";

/** أدوار الموظفين من الأوسع صلاحية إلى الأضيق. */
const STAFF_ROLES_BY_RANK: readonly AppRole[] = ["admin", "accountant", "collector", "readonly"];

/**
 * يختار دور الموظف الذي يُعرض في قائمة الحساب حين يحمل أكثر من دور.
 *
 * The widest role is the one that describes what the person can do; a staff
 * member who is also linked as a renter is still shown by their staff role.
 */
export function primaryStaffRole(roles: readonly AppRole[]): AppRole | null {
  return STAFF_ROLES_BY_RANK.find((role) => roles.includes(role)) ?? null;
}
