import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { parseServerInput } from "@/lib/parseServerInput";
import {
  OWNER_MUST_BE_ACTIVE,
  OWNER_MUST_BE_ADMIN,
  OWNER_MUST_NOT_BE_PLATFORM_ADMIN,
  USER_NOT_FOUND,
} from "@/platform/companyStaffAccount";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

/**
 * عمليات سوبر الأدمن الخاصة بالمالك الأساسي وحذف حسابات الشركات: نقل ملكية
 * الشركة إلى مدير آخر نشط، وحذف أي حساب موظف داخل الشركة.
 *
 * Kept separate from `users.ts` to keep both modules concise and focused on
 * single responsibilities.
 */

/** رفض: لا يمكن حذف حساب مشرف منصة من قائمة حسابات الشركة. */
export const PLATFORM_ADMIN_PROTECTED = "PLATFORM_ADMIN_PROTECTED";

const companyUserTargetSchema = z.object({
  companyId: z.string().uuid(),
  userId: z.string().uuid(),
});

const KNOWN_OWNER_RPC_ERRORS = [
  USER_NOT_FOUND,
  OWNER_MUST_BE_ADMIN,
  OWNER_MUST_BE_ACTIVE,
  OWNER_MUST_NOT_BE_PLATFORM_ADMIN,
  PLATFORM_ADMIN_PROTECTED,
] as const;

/**
 * يستخرج رمز الرفض المعروف من رسالة خطأ RPC إن وُجد.
 */
function mapOwnerRpcError(message: string, rpcName: string): Error {
  for (const code of KNOWN_OWNER_RPC_ERRORS) {
    if (message.includes(code)) {
      return new Error(code);
    }
  }
  return new Error(`${rpcName} failed: ${message}`);
}

/**
 * ينقل علامة المالك الأساسي للشركة إلى مدير نشط آخر داخل الشركة نفسها.
 *
 * Delegates the atomic swap and its `user.owner.transfer` audit row to
 * `platform_set_company_owner` so the partial unique index
 * `profiles_one_owner_per_company` and the audit log commit together without
 * leaving a window with two owners or an unaudited transfer.
 */
export async function platformSetCompanyOwner(input: {
  companyId: string;
  userId: string;
}): Promise<{ userId: string; previousOwnerId: string | null }> {
  const admin = await requirePlatformAdmin();
  const target = parseServerInput(companyUserTargetSchema, input);

  const { data: previousOwnerId, error } = await supabaseAdmin.rpc("platform_set_company_owner", {
    p_company_id: target.companyId,
    p_user_id: target.userId,
    p_actor_id: admin.userId,
  });

  if (error) {
    throw mapOwnerRpcError(error.message, "platform_set_company_owner");
  }

  return { userId: target.userId, previousOwnerId: previousOwnerId ?? null };
}

/**
 * يحذف حساب مستخدم داخل شركة نهائياً من المصادقة والملف الشخصي في معاملة واحدة.
 *
 * Delegates the entire deletion (`ijary.deleting_user` GUC, `auth.users`
 * delete, profile check, and `user.delete` audit row) to
 * `platform_delete_company_user`, so any failure rolls back without leaving
 * the company without its primary owner.
 */
export async function platformDeleteUser(input: {
  companyId: string;
  userId: string;
}): Promise<{ deleted: true; userId: string }> {
  const admin = await requirePlatformAdmin();
  const target = parseServerInput(companyUserTargetSchema, input);

  const { error } = await supabaseAdmin.rpc("platform_delete_company_user", {
    p_company_id: target.companyId,
    p_user_id: target.userId,
    p_actor_id: admin.userId,
  });

  if (error) {
    throw mapOwnerRpcError(error.message, "platform_delete_company_user");
  }

  return { deleted: true, userId: target.userId };
}
