import { createClient } from "@supabase/supabase-js";

import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * يقرأ البريد الإلكتروني الحقيقي لمشرف المنصة من GoTrue بالمعرّف.
 *
 * Super admins sign in with their real email in `auth.users` rather than a
 * synthetic company email, so we need it to verify the current password.
 */
export async function readPlatformAdminEmail(userId: string): Promise<string> {
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
  if (error || !data.user?.email) {
    throw new Error(error?.message ?? "Platform admin email not found");
  }
  return data.user.email;
}

/**
 * يحدّث كلمة مرور مشرف المنصة في GoTrue دون المساس بحقل البريد الإلكتروني.
 *
 * Never calls `updateAuthUserById`, because that helper overwrites `email`
 * with a synthetic address and would lock a super admin out of their panel.
 */
export async function updatePlatformAdminPassword(userId: string, password: string): Promise<void> {
  const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, { password });
  if (error) {
    throw new Error(error.message);
  }
}

/**
 * يتحقق من كلمة المرور الحالية لمشرف المنصة عبر عميل مؤقت غير محفوظ الجلسة.
 *
 * Uses a disposable anon client with `persistSession: false` so the check
 * never alters the caller's active browser or server session, and revokes the
 * throwaway session locally right after a successful sign-in.
 */
export async function verifyPlatformAdminPassword(
  email: string,
  password: string,
): Promise<boolean> {
  const url = process.env.SUPABASE_URL || process.env.SELF_SUPABASE_URL;
  const publishableKey =
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SELF_SUPABASE_PUBLISHABLE_KEY;

  if (!url || !publishableKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY for password verification.");
  }

  const client = createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    if (error.status === 400 || error.code === "invalid_credentials") {
      return false;
    }
    throw new Error(error.message || "GoTrue password verification failed");
  }
  if (!data.session) {
    return false;
  }

  await client.auth.signOut({ scope: "local" }).catch(() => undefined);
  return true;
}

/**
 * يُبطل كل طلبات استعادة كلمة مرور المشرف المفتوحة بعد أي تغيير لكلمة مروره.
 *
 * Called by the code reset and by the signed-in password change, so a code
 * issued before the change cannot set the password afterwards.
 */
export async function revokeOpenPlatformResetCodes(userId: string): Promise<void> {
  const { error } = await supabaseAdmin.rpc("revoke_platform_password_reset_codes", {
    p_user_id: userId,
  });
  if (error) throw new Error(`revoke_platform_password_reset_codes failed: ${error.message}`);
}
