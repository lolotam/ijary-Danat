import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { parseServerInput } from "@/lib/parseServerInput";
import { writePlatformAudit } from "@/platform/audit";
import { deleteAuthUser } from "@/platform/authAdmin.server";
import {
  OWNER_MUST_BE_ACTIVE,
  OWNER_MUST_BE_ADMIN,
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

const KNOWN_OWNER_RPC_ERRORS = [USER_NOT_FOUND, OWNER_MUST_BE_ADMIN, OWNER_MUST_BE_ACTIVE] as const;

/**
 * يستخرج رمز الرفض المعروف من رسالة خطأ RPC إن وُجد.
 */
function mapOwnerRpcError(message: string): Error {
  for (const code of KNOWN_OWNER_RPC_ERRORS) {
    if (message.includes(code)) {
      return new Error(code);
    }
  }
  return new Error(`platform_set_company_owner failed: ${message}`);
}

/**
 * ينقل علامة المالك الأساسي للشركة إلى مدير نشط آخر داخل الشركة نفسها.
 *
 * Delegates the atomic swap to `platform_set_company_owner` so the partial
 * unique index `profiles_one_owner_per_company` is satisfied in one statement
 * block without leaving a window with two owners or an invalid target.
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
  });

  if (error) {
    throw mapOwnerRpcError(error.message);
  }

  await writePlatformAudit({
    action: "user.owner.transfer",
    entity: "user",
    entityId: target.userId,
    companyId: target.companyId,
    actorId: admin.userId,
    before: { owner_user_id: previousOwnerId ?? null },
    after: { owner_user_id: target.userId },
  });

  return { userId: target.userId, previousOwnerId: previousOwnerId ?? null };
}

/**
 * يحذف حساب مستخدم داخل شركة نهائياً من GoTrue وقاعدة البيانات.
 *
 * If the target is the company's primary owner, `is_company_owner` is cleared
 * first under `service_role` (which is privileged for UPDATE on `profiles`),
 * because the `auth.users` cascade DELETE runs as `postgres` and the DELETE
 * trigger intentionally refuses to delete any row still marked as owner. If
 * GoTrue fails, the owner flag is restored so the company is never left
 * without an owner after a failed delete.
 */
export async function platformDeleteUser(input: {
  companyId: string;
  userId: string;
}): Promise<{ deleted: true; userId: string }> {
  const admin = await requirePlatformAdmin();
  const target = parseServerInput(companyUserTargetSchema, input);

  const { data: profile, error: lookupError } = await supabaseAdmin
    .from("profiles")
    .select("id, username, display_name, is_company_owner")
    .eq("id", target.userId)
    .eq("company_id", target.companyId)
    .maybeSingle();

  if (lookupError) {
    throw new Error(`profiles lookup failed: ${lookupError.message}`);
  }
  if (!profile) {
    throw new Error(USER_NOT_FOUND);
  }

  const { data: platformAdmin, error: adminCheckError } = await supabaseAdmin
    .from("platform_admins")
    .select("user_id")
    .eq("user_id", target.userId)
    .maybeSingle();

  if (adminCheckError) {
    throw new Error(`platform_admins lookup failed: ${adminCheckError.message}`);
  }
  if (platformAdmin) {
    throw new Error(PLATFORM_ADMIN_PROTECTED);
  }

  if (profile.is_company_owner) {
    const cleared = await supabaseAdmin
      .from("profiles")
      .update({ is_company_owner: false })
      .eq("id", target.userId)
      .eq("company_id", target.companyId);

    if (cleared.error) {
      throw new Error(`failed to clear primary owner flag: ${cleared.error.message}`);
    }
  }

  const deleted = await deleteAuthUser(target.userId);
  if (deleted.error) {
    if (profile.is_company_owner) {
      const restored = await supabaseAdmin
        .from("profiles")
        .update({ is_company_owner: true })
        .eq("id", target.userId)
        .eq("company_id", target.companyId);
      if (restored.error) {
        throw new Error(
          `auth user deletion failed (${deleted.error.message}) and restoring primary owner flag failed (${restored.error.message}); the company is left without a primary owner until one is set again`,
        );
      }
    }
    throw new Error(`auth user deletion failed: ${deleted.error.message}`);
  }

  // `profiles.id references auth.users(id) on delete cascade`, so this read
  // should find nothing; confirm it rather than assuming, matching `deleteAppUser.ts`.
  const survivor = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("id", target.userId)
    .maybeSingle();

  if (survivor.data) {
    const cleanup = await supabaseAdmin.from("profiles").delete().eq("id", target.userId);
    if (cleanup.error) {
      throw new Error(
        `the sign-in account was deleted but its profile row could not be removed: ${cleanup.error.message}`,
      );
    }
  }

  await writePlatformAudit({
    action: "user.delete",
    entity: "user",
    entityId: target.userId,
    companyId: target.companyId,
    actorId: admin.userId,
    before: {
      username: profile.username,
      display_name: profile.display_name,
      was_company_owner: profile.is_company_owner,
    },
    after: null,
  });

  return { deleted: true, userId: target.userId };
}
