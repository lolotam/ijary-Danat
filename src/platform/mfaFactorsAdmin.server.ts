import { createClient } from "@supabase/supabase-js";
import { getRequest } from "@tanstack/react-start/server";

import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/database.types";

interface PostgrestErrorLike {
  message: string;
}

interface PlatformRecoveryCodesTable {
  delete(): {
    eq(column: "user_id", value: string): Promise<{ error: PostgrestErrorLike | null }>;
  };
  insert(
    rows: Array<{ user_id: string; code_hash: string }>,
  ): Promise<{ error: PostgrestErrorLike | null }>;
  update(values: { used_at: string | null }): {
    eq(column: "id", value: string): Promise<{ error: PostgrestErrorLike | null }>;
    eq(
      column: "user_id",
      value: string,
    ): {
      eq(
        column: "code_hash",
        value: string,
      ): {
        is(
          column: "used_at",
          value: null,
        ): {
          select(columns: "id"): {
            maybeSingle(): Promise<{
              data: { id: string } | null;
              error: PostgrestErrorLike | null;
            }>;
          };
        };
      };
    };
  };
}

/**
 * يعيد مؤشر جدول رموز استرداد المنصة مع تحويل محلي ضيق لحين وصول الأنواع المولَّدة.
 *
 * Generated types for `platform_mfa_recovery_codes` land with the parent PR.
 */
function platformRecoveryCodesTable(): PlatformRecoveryCodesTable {
  return supabaseAdmin.from(
    "platform_mfa_recovery_codes" as never,
  ) as unknown as PlatformRecoveryCodesTable;
}

/**
 * يحذف جميع عوامل المصادقة الثنائية المسجَّلة للمستخدم عبر واجهة GoTrue الإدارية.
 */
export async function deleteAllAuthFactors(userId: string): Promise<void> {
  const { data, error: listError } = await supabaseAdmin.auth.admin.mfa.listFactors({ userId });
  if (listError) {
    throw new Error(listError.message);
  }

  for (const factor of data?.factors ?? []) {
    const { error: deleteError } = await supabaseAdmin.auth.admin.mfa.deleteFactor({
      userId,
      id: factor.id,
    });
    if (deleteError) {
      throw new Error(deleteError.message);
    }
  }
}

/**
 * يستبدل جميع رموز استرداد مشرف المنصة بمجموعة بصمات جديدة.
 */
export async function replacePlatformRecoveryCodes(
  userId: string,
  codeHashes: string[],
): Promise<void> {
  const { error: deleteError } = await platformRecoveryCodesTable().delete().eq("user_id", userId);
  if (deleteError) {
    throw new Error(deleteError.message);
  }

  if (codeHashes.length === 0) {
    return;
  }

  const rows = codeHashes.map((codeHash) => ({ user_id: userId, code_hash: codeHash }));
  const { error: insertError } = await platformRecoveryCodesTable().insert(rows);
  if (insertError) {
    throw new Error(insertError.message);
  }
}

/**
 * يستهلك رمز استرداد واحداً لمشرف المنصة ذرياً ويعيد معرّف الصف أو null إذا كان غير صالح.
 */
export async function consumePlatformRecoveryCode(
  userId: string,
  codeHash: string,
): Promise<string | null> {
  const { data, error } = await platformRecoveryCodesTable()
    .update({ used_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("code_hash", codeHash)
    .is("used_at", null)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }
  return data?.id ?? null;
}

/**
 * يعيد `used_at` إلى null عند فشل حذف عوامل GoTrue حتى لا يضيع الرمز دون فك القفل.
 */
export async function restorePlatformRecoveryCode(rowId: string): Promise<void> {
  const { error } = await platformRecoveryCodesTable().update({ used_at: null }).eq("id", rowId);
  if (error) {
    throw new Error(error.message);
  }
}

/**
 * يحذف جميع رموز استرداد مشرف المنصة المتبقية بعد إزالة العوامل بنجاح.
 */
export async function deleteAllPlatformRecoveryCodes(userId: string): Promise<void> {
  const { error } = await platformRecoveryCodesTable().delete().eq("user_id", userId);
  if (error) {
    throw new Error(error.message);
  }
}

/**
 * يتحقق عبر `service_role` من وجود صف نشط للمستخدم في جدول `platform_admins`.
 *
 * Used during `aal1` recovery-code redemption because `is_platform_admin()`
 * requires `aal2` while the admin's `mfa_enabled` flag is true.
 */
export async function isActivePlatformAdmin(userId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("platform_admins")
    .select("user_id")
    .eq("user_id", userId)
    .eq("is_active", true)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }
  return Boolean(data);
}

/**
 * يتحقق من رمز Bearer في الطلب الحالي عند مستوى `aal1` عبر GoTrue، ويرفض جلسات الدعم الفني.
 *
 * `requireSupabaseAuth` rejects `aal1` sessions when `current_company_id()` is
 * null because of an enrolled factor; recovery redemption validates the token
 * directly with GoTrue and never trusts a user id from the request body.
 */
export async function authenticateBearerUserAal1(): Promise<{ userId: string }> {
  const request = getRequest();
  const authHeader = request.headers.get("authorization") ?? request.headers.get("Authorization");
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    throw new Error("Unauthorized");
  }
  const token = authHeader.slice("bearer ".length).trim();
  if (!token) {
    throw new Error("Unauthorized");
  }

  assertNotSupportSession(null);

  const url = process.env.SUPABASE_URL || process.env.SELF_SUPABASE_URL;
  const publishableKey =
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SELF_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !publishableKey) {
    throw new Error("Server misconfigured: SUPABASE_URL missing");
  }

  const supabase = createClient<Database>(url, publishableKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    throw new Error("Unauthorized");
  }

  return { userId: data.user.id };
}
