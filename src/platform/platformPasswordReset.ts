import { maskEmail } from "@/auth/maskDestination";
import {
  generateResetCode,
  hashResetCode,
  hashResetIdentifier,
  RESET_REQUEST_TTL_MINUTES,
  withResponseFloor,
  type FloorClock,
  type MaskedChannel,
} from "@/auth/passwordResetCode.server";
import { updatePasswordWithOutcome } from "@/auth/passwordUpdateOutcome.server";
import { brandNameFor, PLATFORM_BRANDING } from "@/fns/publicBranding";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/database.types";
import { applyEmailLogo } from "@/lib/emailLogo";
import { passwordResetCodeEmail, RESET_CODE_TTL_MINUTES } from "@/lib/passwordResetCodeTemplates";
import { writePlatformAudit } from "@/platform/audit";
import { signOutAuthUser } from "@/platform/authAdmin.server";
import { deliverPlatformEmail } from "@/platform/platformEmail";

/**
 * استعادة كلمة مرور مشرف المنصة برمز من 6 أرقام على بريده، بمُرسِل المنصة فقط (spec B1، B7).
 *
 * Same three steps and the same uniform answers as the company flow, on the
 * platform tables (`service_role` only). The password is the only thing that
 * changes: TOTP factors, recovery codes and the `platform_admins` row are
 * never touched (B7), so a super admin still passes `/platform/mfa` after the
 * reset. The admin-host check lives in the server-function wrappers.
 */

/** نطاق بصمة المعرّف لطلبات المنصة؛ يفصلها عن نطاقات الشركات. */
const PLATFORM_SCOPE = "platform";

/** سياق طلب المنصة: عنوان الزائر وساعة قابلة للاستبدال. */
export interface PlatformResetContext {
  clientIp: string | null;
  clock?: FloorClock;
}

/** صف طلب استعادة المنصة. */
type PlatformResetRow = Database["public"]["Tables"]["platform_password_reset_codes"]["Row"];

/**
 * يجد مشرف المنصة النشط الذي يطابق بريده المكتوب، أو null.
 *
 * Super admins are a handful of rows and GoTrue has no lookup by email in
 * the admin API, so each active admin's email is read and compared
 * case-insensitively. An inactive row never matches.
 */
async function findActivePlatformAdmin(
  email: string,
): Promise<{ id: string; email: string } | null> {
  const wanted = email.trim().toLowerCase();
  const { data, error } = await supabaseAdmin
    .from("platform_admins")
    .select("user_id")
    .eq("is_active", true);
  if (error) throw new Error(`platform_admins read failed: ${error.message}`);
  for (const row of data ?? []) {
    const user = await supabaseAdmin.auth.admin.getUserById(row.user_id);
    const address = user.data.user?.email?.trim().toLowerCase();
    if (address && address === wanted) return { id: row.user_id, email: address };
  }
  return null;
}

/** رمز التدقيق حين يبلغ المشرف حدّه الخفي فيُتخطّى التسليم. */
const ACCOUNT_RATE_LIMITED = "ACCOUNT_RATE_LIMITED";

/**
 * يحجز خانة في حدود معدّل المنصة، ويعيد true عند السماح.
 *
 * Same kinds as the company function: `send` is the visible limit on the
 * identifier hash, `user_send` the hidden cap on the admin's user id.
 */
async function reservePlatformSlot(
  kind: "request" | "send" | "user_send",
  accountKey: string,
  clientIp: string | null,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("reserve_platform_password_reset_slot", {
    p_kind: kind,
    p_account_key: accountKey,
    p_client_ip: clientIp,
  });
  if (error) throw new Error(`reserve_platform_password_reset_slot failed: ${error.message}`);
  return data === "allowed";
}

/**
 * يكتب حدث استعادة في سجل تدقيق المنصة، ويسجّل الفشل دون أن يُفشل الخطوة.
 */
async function auditPlatformReset(
  action: string,
  userId: string,
  ip: string | null,
  after: Record<string, Json> = {},
): Promise<void> {
  try {
    await writePlatformAudit({
      action,
      entity: "platform_admin",
      entityId: userId,
      actorId: userId,
      after,
      ip,
    });
  } catch (error) {
    console.error(`[platform-password-reset] ${action} audit failed:`, error);
  }
}

/**
 * الخطوة الأولى: البريد ← طلب ووجهة بريد مخفية، بالشكل نفسه لكل بريد مكتوب.
 *
 * The mask is always the typed email's own mask, which is exactly what a
 * real admin would see, so the answer says nothing about the address.
 */
export async function startPlatformResetCode(
  context: PlatformResetContext,
  input: { email: string },
): Promise<
  | { ok: true; requestId: string; channels: MaskedChannel[] }
  | { ok: false; error: "RESET_RATE_LIMITED" }
> {
  return withResponseFloor(
    "platform start",
    async () => {
      const identifierHash = hashResetIdentifier(PLATFORM_SCOPE, input.email);
      if (!(await reservePlatformSlot("request", identifierHash, context.clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }
      const admin = await findActivePlatformAdmin(input.email);
      const { data, error } = await supabaseAdmin
        .from("platform_password_reset_codes")
        .insert({
          user_id: admin?.id ?? null,
          identifier_hash: identifierHash,
          client_ip: context.clientIp,
        })
        .select("id")
        .single();
      if (error) throw new Error(`platform_password_reset_codes insert failed: ${error.message}`);
      return {
        ok: true as const,
        requestId: data.id,
        channels: [{ channel: "email" as const, masked: maskEmail(input.email) }],
      };
    },
    context.clock,
  );
}

/**
 * يقرأ طلب المنصة الصالح للإرسال، أو null للمفقود أو المستهلك أو المقفل أو القديم.
 */
async function loadSendablePlatformRequest(requestId: string): Promise<PlatformResetRow | null> {
  const { data, error } = await supabaseAdmin
    .from("platform_password_reset_codes")
    .select("*")
    .eq("id", requestId)
    .maybeSingle();
  if (error) throw new Error(`platform_password_reset_codes read failed: ${error.message}`);
  if (!data || data.consumed_at || data.locked_at) return null;
  const ageMs = Date.now() - new Date(data.created_at).getTime();
  return ageMs > RESET_REQUEST_TTL_MINUTES * 60_000 ? null : data;
}

/**
 * يسجّل إرسالاً على طلب المنصة؛ الطلب الوهمي يأخذ الكتابة نفسها بلا بصمة رمز.
 */
async function markPlatformSent(
  row: PlatformResetRow,
  destinationHint: string | null,
  codeHash: string | null,
): Promise<void> {
  const now = Date.now();
  const { error } = await supabaseAdmin
    .from("platform_password_reset_codes")
    .update({
      destination_hint: destinationHint,
      code_hash: codeHash,
      expires_at: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      last_sent_at: new Date(now).toISOString(),
      sends: row.sends + 1,
    })
    .eq("id", row.id);
  if (error) throw new Error(`platform_password_reset_codes update failed: ${error.message}`);
}

/**
 * يرسل الرمز إلى بريد المشرف الحقيقي، ويعيد رمز فشل أو null.
 */
async function deliverPlatformCode(
  row: PlatformResetRow & { user_id: string },
): Promise<string | null> {
  const user = await supabaseAdmin.auth.admin.getUserById(row.user_id);
  const email = user.data.user?.email;
  if (!email) return "ACCOUNT_UNAVAILABLE";
  const code = generateResetCode();
  await markPlatformSent(row, maskEmail(email), hashResetCode(row.id, code));
  const senderName = brandNameFor(PLATFORM_BRANDING, "ar");
  const message = passwordResetCodeEmail({ locale: "ar", senderName, code });
  const delivery = await deliverPlatformEmail({
    to: email,
    subject: message.subject,
    html: applyEmailLogo(message.html, null, senderName),
    text: message.text,
  });
  if (delivery.ok) return null;
  // Only the fixed code is logged: provider text could echo the reset code.
  console.error("[platform-password-reset] delivery failed:", delivery.error);
  return delivery.error === "EMAIL_TEST_NOT_CONFIGURED" ? "NOT_CONFIGURED" : "DELIVERY_FAILED";
}

/**
 * الخطوة الثانية: يرسل الرمز ويعيد `{ ok: true }` نفسه للحقيقي والوهمي وفشل الإرسال.
 *
 * The visible limit is keyed on the identifier hash, as in the company flow,
 * so it trips the same way for a real admin and an unknown email; the
 * per-admin cap is enforced after it and, once spent, skips delivery behind
 * the same `{ ok: true }`.
 */
export async function sendPlatformResetCode(
  context: PlatformResetContext,
  input: { requestId: string },
): Promise<{ ok: true } | { ok: false; error: "RESET_RATE_LIMITED" | "RESET_REQUEST_INVALID" }> {
  return withResponseFloor(
    "platform send",
    async () => {
      const row = await loadSendablePlatformRequest(input.requestId);
      if (!row) return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };
      if (!(await reservePlatformSlot("send", row.identifier_hash, context.clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }
      if (!row.user_id) {
        await markPlatformSent(row, null, null);
        return { ok: true as const };
      }
      const failure = (await reservePlatformSlot("user_send", row.user_id, context.clientIp))
        ? await deliverPlatformCode({ ...row, user_id: row.user_id })
        : ACCOUNT_RATE_LIMITED;
      await auditPlatformReset("platform.password_reset.request", row.user_id, context.clientIp, {
        channel: "email",
        ok: failure === null,
        ...(failure ? { error_code: failure } : {}),
      });
      return { ok: true as const };
    },
    context.clock,
  );
}

/**
 * الخطوة الثالثة: يتحقق من الرمز ثم يغيّر كلمة المرور وحدها وينهي الجلسات (D7، B7).
 *
 * `updateUserById` is called directly rather than through
 * `updateAuthUserById`, which would overwrite a super admin's real login
 * email with a synthetic one. MFA factors are deliberately left alone.
 */
export async function confirmPlatformResetCode(
  context: PlatformResetContext,
  input: { requestId: string; code: string; newPassword: string },
): Promise<
  | { ok: true }
  | {
      ok: false;
      error: "RESET_CODE_INVALID" | "RESET_HELD" | "RESET_PASSWORD_REJECTED" | "RESET_FAILED";
    }
> {
  const before = await supabaseAdmin
    .from("platform_password_reset_codes")
    .select("user_id, locked_at")
    .eq("id", input.requestId)
    .maybeSingle();
  if (before.error)
    throw new Error(`platform_password_reset_codes read failed: ${before.error.message}`);
  if (!before.data) return { ok: false, error: "RESET_CODE_INVALID" };

  const consumed = await supabaseAdmin.rpc("consume_platform_password_reset_code", {
    p_id: input.requestId,
    p_code_hash: hashResetCode(input.requestId, input.code),
  });
  if (consumed.error) {
    throw new Error(`consume_platform_password_reset_code failed: ${consumed.error.message}`);
  }
  const result = (consumed.data ?? [])[0];
  if (result?.status === "held") return { ok: false, error: "RESET_HELD" };
  if (result?.status !== "ok" || !result.user_id) {
    if (result?.status === "locked" && !before.data.locked_at && before.data.user_id) {
      await auditPlatformReset(
        "platform.password_reset.lockout",
        before.data.user_id,
        context.clientIp,
      );
    }
    return { ok: false, error: "RESET_CODE_INVALID" };
  }

  const userId = result.user_id;
  const outcome = await updatePasswordWithOutcome(() =>
    supabaseAdmin.auth.admin.updateUserById(userId, { password: input.newPassword }),
  );
  if (outcome.kind === "rejected") {
    const restored = await supabaseAdmin.rpc("unconsume_platform_password_reset_code", {
      p_id: input.requestId,
    });
    if (restored.error)
      console.error("unconsume_platform_password_reset_code failed:", restored.error.message);
    return { ok: false, error: "RESET_PASSWORD_REJECTED" };
  }
  if (outcome.kind === "ambiguous") {
    console.error("[platform-password-reset] ambiguous password update:", outcome.message);
    await auditPlatformReset("platform.password_reset.ambiguous", userId, context.clientIp);
    const held = await supabaseAdmin.rpc("record_platform_password_reset_ambiguous", {
      p_user_id: userId,
    });
    if (held.error)
      console.error("record_platform_password_reset_ambiguous failed:", held.error.message);
    return { ok: false, error: "RESET_FAILED" };
  }

  const recorded = await supabaseAdmin.rpc("record_platform_password_reset_success", {
    p_user_id: userId,
  });
  if (recorded.error)
    console.error("record_platform_password_reset_success failed:", recorded.error.message);
  const signedOut = await signOutAuthUser(userId);
  if (signedOut.error)
    console.error("[platform-password-reset] session revoke failed:", signedOut.error.message);
  await auditPlatformReset("platform.password_reset.success", userId, context.clientIp, {
    ...(signedOut.error ? { cleanup_failed: true } : {}),
  });
  return { ok: true };
}
