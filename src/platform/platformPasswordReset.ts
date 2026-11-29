import { maskEmail } from "@/auth/maskDestination";
import {
  generateResetCode,
  hashResetCode,
  hashResetIdentifier,
  RESET_REQUEST_TTL_MINUTES,
  runWithinDeadline,
  withResponseFloor,
  type FloorClock,
  type MaskedChannel,
} from "@/auth/passwordResetCode.server";
import { type ResetSendClaim, resetSendClaimOutcome } from "@/auth/passwordResetClaim.server";
import {
  PasswordPermitFailedError,
  PasswordWriteBusyError,
  writePasswordUnderReservation,
} from "@/auth/passwordWrite.server";
import { brandNameFor, PLATFORM_BRANDING } from "@/fns/publicBranding";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/database.types";
import { applyEmailLogo } from "@/lib/emailLogo";
import { passwordResetCodeEmail, RESET_CODE_TTL_MINUTES } from "@/lib/passwordResetCodeTemplates";
import { writePlatformAudit } from "@/platform/audit";
import { signOutAuthUser } from "@/platform/authAdmin.server";
import { deliverPlatformEmail } from "@/platform/platformEmail";
import { platformPasswordWriteStore } from "@/platform/platformPasswordWriteStore.server";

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
 * the admin API, so every active admin's email is read and compared
 * case-insensitively. All lookups run and all are compared, with no early
 * exit, so the time taken does not depend on where in the roster a match sits.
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
  const users = await Promise.all(
    (data ?? []).map(async (row) => {
      const user = await supabaseAdmin.auth.admin.getUserById(row.user_id);
      return { id: row.user_id, email: user.data.user?.email?.trim().toLowerCase() ?? null };
    }),
  );
  let match: { id: string; email: string } | null = null;
  for (const user of users) {
    if (user.email && user.email === wanted && !match) match = { id: user.id, email: user.email };
  }
  return match;
}

/**
 * يتحقق أن المستخدم ما زال على قائمة مشرفي المنصة النشطين.
 *
 * Read again at send time: an admin removed from the roster after the start
 * step must not receive a code (the consume rechecks it in SQL too).
 */
async function isActivePlatformAdmin(userId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("platform_admins")
    .select("user_id")
    .eq("user_id", userId)
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw new Error(`platform_admins read failed: ${error.message}`);
  return data !== null;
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
  } catch {
    console.error(`[platform-password-reset] ${action} PLATFORM_AUDIT_FAILED`);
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
 * يقرأ طلب المنصة الحديث، أو null للمفقود أو القديم.
 *
 * A consumed or locked request is still returned and answered like a decoy
 * (same visible limit, same acknowledgement, no delivery); the claim and the
 * consume both refuse it, so verification stays fail-closed.
 */
async function loadRecentPlatformRequest(requestId: string): Promise<PlatformResetRow | null> {
  const { data, error } = await supabaseAdmin
    .from("platform_password_reset_codes")
    .select("*")
    .eq("id", requestId)
    .maybeSingle();
  if (error) throw new Error(`platform_password_reset_codes read failed: ${error.message}`);
  if (!data) return null;
  const ageMs = Date.now() - new Date(data.created_at).getTime();
  return ageMs > RESET_REQUEST_TTL_MINUTES * 60_000 ? null : data;
}

/**
 * يحجز الإرسال على طلب المنصة ذرّياً ويكتب حالته، ويعيد نتيجة الحجز.
 *
 * Compare-and-set on `sends`, `consumed_at` and `locked_at`, as in the company
 * flow: of two concurrent sends only one delivers. Decoys, real sends and
 * skipped sends write the same columns; `destination_hint` stays null. A new
 * hash is refused while a password write of the admin is in flight
 * (`guard_password_reset_code`, 350), leaving the request pending.
 */
async function claimPlatformSend(
  row: PlatformResetRow,
  codeHash: string | null,
): Promise<ResetSendClaim> {
  const now = Date.now();
  const { data, error } = await supabaseAdmin
    .from("platform_password_reset_codes")
    .update({
      destination_hint: null,
      code_hash: codeHash,
      expires_at: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      last_sent_at: new Date(now).toISOString(),
      sends: row.sends + 1,
    })
    .eq("id", row.id)
    .eq("sends", row.sends)
    .is("consumed_at", null)
    .is("locked_at", null)
    .select("id");
  return resetSendClaimOutcome("platform_password_reset_codes", error, data);
}

/**
 * يحجز إرسالاً متخطّى لطلب المنصة دون أن يمسّ رمزاً سابقاً، كما في الشركة.
 *
 * With a code already on the request only `sends` and `last_sent_at` move, so
 * that code still verifies; a request that never had one gets the hashless
 * placeholder.
 */
async function claimSkippedPlatformSend(row: PlatformResetRow): Promise<boolean> {
  if (!row.code_hash) return (await claimPlatformSend(row, null)) === "claimed";
  const { data, error } = await supabaseAdmin
    .from("platform_password_reset_codes")
    .update({ last_sent_at: new Date().toISOString(), sends: row.sends + 1 })
    .eq("id", row.id)
    .eq("sends", row.sends)
    .is("consumed_at", null)
    .is("locked_at", null)
    .select("id");
  if (error) throw new Error("platform_password_reset_codes update failed");
  return (data ?? []).length === 1;
}

/**
 * ينفّذ خطوات تسليم رمز المشرف الحقيقي بالترتيب، ويعيد رمز فشل ثابتاً أو null.
 *
 * The hidden cap, the roster recheck and the address read all run here, behind
 * the deadline; a skipped send still claims the row and keeps an earlier code.
 */
async function deliverPlatformCode(
  row: PlatformResetRow & { user_id: string },
  clientIp: string | null,
): Promise<string | null> {
  if (!(await reservePlatformSlot("user_send", row.user_id, clientIp))) {
    await claimSkippedPlatformSend(row);
    return ACCOUNT_RATE_LIMITED;
  }
  const email = (await isActivePlatformAdmin(row.user_id))
    ? (await supabaseAdmin.auth.admin.getUserById(row.user_id)).data.user?.email
    : undefined;
  if (!email) {
    await claimSkippedPlatformSend(row);
    return "ACCOUNT_UNAVAILABLE";
  }
  const code = generateResetCode();
  const claim = await claimPlatformSend(row, hashResetCode(row.id, code));
  if (claim === "lost") return "SEND_RACE_LOST";
  if (claim === "write_in_flight") return "PASSWORD_WRITE_IN_FLIGHT";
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
 * يسلّم الرمز لمشرف حقيقي ويدقّق النتيجة برمز ثابت؛ لا يرمي أبداً.
 */
async function deliverAndAuditPlatformCode(
  row: PlatformResetRow & { user_id: string },
  clientIp: string | null,
): Promise<void> {
  let failure: string | null;
  try {
    failure = await deliverPlatformCode(row, clientIp);
  } catch (error) {
    console.error(
      "[platform-password-reset] send step failed:",
      error instanceof Error ? error.message : String(error),
    );
    failure = "SEND_STEP_FAILED";
  }
  await auditPlatformReset("platform.password_reset.request", row.user_id, clientIp, {
    channel: "email",
    ok: failure === null,
    ...(failure ? { error_code: failure } : {}),
  });
}

/**
 * الخطوة الثانية: يرسل الرمز ويعيد `{ ok: true }` نفسه للحقيقي والوهمي والمستعمل وفشل الإرسال.
 *
 * The visible limit is keyed on the identifier hash, as in the company flow,
 * so it trips the same way for a real admin and an unknown email. A real
 * delivery is waited for at most `RESET_DELIVERY_DEADLINE_MS`, below the
 * response floor, and finishes in the background past it.
 */
export async function sendPlatformResetCode(
  context: PlatformResetContext,
  input: { requestId: string },
): Promise<{ ok: true } | { ok: false; error: "RESET_RATE_LIMITED" | "RESET_REQUEST_INVALID" }> {
  return withResponseFloor(
    "platform send",
    async () => {
      const row = await loadRecentPlatformRequest(input.requestId);
      if (!row) return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };
      if (!(await reservePlatformSlot("send", row.identifier_hash, context.clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }
      const userId = row.user_id;
      if (!userId || row.consumed_at || row.locked_at) {
        // Same deadline and error handling as a real send (company flow alike).
        await runWithinDeadline("platform send", () => claimPlatformSend(row, null));
        return { ok: true as const };
      }
      await runWithinDeadline("platform send", () =>
        deliverAndAuditPlatformCode({ ...row, user_id: userId }, context.clientIp),
      );
      return { ok: true as const };
    },
    context.clock,
  );
}

/**
 * ينهي جلسات المشرف بعد أن قبل GoTrue كلمة المرور وبعد الإنهاء، ولا يرمي أبداً.
 *
 * Open codes are already revoked by `finalize_platform_password_reset`, which
 * runs first; a failed sign-out is logged with a fixed code and reported.
 */
async function signOutAfterPlatformReset(userId: string): Promise<boolean> {
  try {
    const signedOut = await signOutAuthUser(userId);
    if (!signedOut.error) return false;
  } catch {
    // Reported below with the same fixed code.
  }
  console.error("[platform-password-reset] SESSION_REVOKE_FAILED");
  return true;
}

/**
 * يعيد فتح طلب المنصة بعد رفض قاطع من GoTrue، للمحاولة التي ما زالت تملك الحجز الحيّ وحدها.
 */
async function reopenRejectedPlatformCode(requestId: string, attemptId: string): Promise<void> {
  const restored = await supabaseAdmin.rpc("unconsume_platform_password_reset_code", {
    p_id: requestId,
    p_attempt_id: attemptId,
  });
  if (restored.error) throw new Error("unconsume_platform_password_reset_code failed");
}

/**
 * الخطوة الثالثة: يتحقق من الرمز ثم يغيّر كلمة المرور وحدها وينهي الجلسات (D7، B7).
 *
 * `updateUserById` is called directly rather than through
 * `updateAuthUserById`, which would overwrite a super admin's real login
 * email with a synthetic one. MFA factors are deliberately left alone. The
 * lockout audit is written by the consume RPC; the request is read first for
 * every id, real or decoy, so the round trips stay the same.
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
    .select("id")
    .eq("id", input.requestId)
    .maybeSingle();
  if (before.error) throw new Error("platform_password_reset_codes read failed");
  if (!before.data) return { ok: false, error: "RESET_CODE_INVALID" };

  const consumed = await supabaseAdmin.rpc("consume_platform_password_reset_code", {
    p_id: input.requestId,
    p_code_hash: hashResetCode(input.requestId, input.code),
    p_client_ip: context.clientIp,
  });
  if (consumed.error) throw new Error("consume_platform_password_reset_code failed");
  const result = (consumed.data ?? [])[0];
  if (result?.status === "held") return { ok: false, error: "RESET_HELD" };
  if (result?.status !== "ok" || !result.user_id || !result.attempt_id) {
    return { ok: false, error: "RESET_CODE_INVALID" };
  }

  const userId = result.user_id;
  const attemptId = result.attempt_id;
  let written;
  try {
    written = await writePasswordUnderReservation(
      platformPasswordWriteStore({ userId, attemptId }),
      () => supabaseAdmin.auth.admin.updateUserById(userId, { password: input.newPassword }),
      {
        scope: "platform-password-reset",
        onRejected: () => reopenRejectedPlatformCode(input.requestId, attemptId),
        signOutOnAmbiguous: () => signOutAuthUser(userId),
      },
    );
  } catch (error) {
    // The reservation expired or was taken over before the permit.
    if (error instanceof PasswordWriteBusyError) return { ok: false, error: "RESET_HELD" };
    // Definitive permit rejection already reopened the code and released the
    // reservation without writing anything, so no ambiguous audit is needed.
    if (error instanceof PasswordPermitFailedError) return { ok: false, error: "RESET_FAILED" };
    throw error;
  }
  if (written.kind === "rejected") return { ok: false, error: "RESET_PASSWORD_REJECTED" };
  if (written.kind === "ambiguous") {
    await auditPlatformReset("platform.password_reset.ambiguous", userId, context.clientIp);
    return { ok: false, error: "RESET_FAILED" };
  }

  const signOutFailed = await signOutAfterPlatformReset(userId);
  await auditPlatformReset("platform.password_reset.success", userId, context.clientIp, {
    ...(signOutFailed || written.revokeFailed ? { cleanup_failed: true } : {}),
  });
  return { ok: true };
}
