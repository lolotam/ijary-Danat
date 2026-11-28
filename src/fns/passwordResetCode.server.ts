import type { SupabaseClient } from "@supabase/supabase-js";

import {
  decoyChannels,
  generateResetCode,
  hashResetCode,
  hashResetIdentifier,
  RESET_REQUEST_TTL_MINUTES,
  withResponseFloor,
  type FloorClock,
  type MaskedChannel,
  type ResetChannel,
} from "@/auth/passwordResetCode.server";
import { updatePasswordWithOutcome } from "@/auth/passwordUpdateOutcome.server";
import { companyClient } from "@/company/companyClient.server";
import type { RequestCompany } from "@/company/requestCompany.server";
import {
  clearMustChangePassword,
  holdAmbiguousReset,
  revokeOpenTokens,
} from "@/fns/passwordResetAccount.server";
import {
  accountDestinations,
  enabledResetChannels,
  loadCompanyResetChannels,
  loadResetAccount,
  loadResetAccountById,
  type ResetAudience,
} from "@/fns/passwordResetDestinations.server";
import {
  redactResetCode,
  sendResetCodeEmail,
  sendResetCodeWhatsApp,
} from "@/fns/passwordResetSenders.server";
import { brandNameFor } from "@/fns/publicBranding";
import { readPublicBranding } from "@/fns/publicBranding.server";
import type { Database, Json } from "@/integrations/supabase/database.types";
import { RESET_CODE_TTL_MINUTES } from "@/lib/passwordResetCodeTemplates";
import { signOutAuthUser, updateAuthUserById } from "@/platform/authAdmin.server";

/**
 * استعادة كلمة المرور برمز من 6 أرقام لموظفي الشركة ومستأجريها (spec B2–B9).
 *
 * Three steps, each answering the same shape for a real account, an unknown
 * one and a failed delivery, so the screens cannot be used to learn whether an
 * account exists (B4, D4). Every read and write runs on the host company's
 * client, so a request id minted on another company's host is simply not
 * found (B9). The plaintext code exists only inside `sendResetCode`, between
 * its generation and the provider call.
 */

/** سياق الطلب: شركة المضيف، وعنوان العميل، وساعة قابلة للاستبدال في الاختبارات. */
export interface ResetCodeContext {
  company: RequestCompany;
  clientIp: string | null;
  clock?: FloorClock;
}

/** أخطاء رمز الاستعادة التي قد تصل إلى المتصفح. */
export type ResetCodeError =
  | "RESET_RATE_LIMITED"
  | "RESET_REQUEST_INVALID"
  | "RESET_CODE_INVALID"
  | "RESET_HELD"
  | "RESET_PASSWORD_REJECTED"
  | "RESET_FAILED";

/** رد خطوة التعريف. */
export type StartResetCodeResult =
  | { ok: true; requestId: string; channels: MaskedChannel[] }
  | { ok: false; error: "RESET_RATE_LIMITED" };

/** رد خطوة الإرسال: نفس الإقرار لكل حالة غير مرفوضة. */
export type SendResetCodeResult =
  | { ok: true }
  | { ok: false; error: "RESET_RATE_LIMITED" | "RESET_REQUEST_INVALID" };

/** رد خطوة التحقق وتعيين كلمة المرور. */
export type ConfirmResetCodeResult =
  | { ok: true; portalAccount: boolean }
  | { ok: false; error: Exclude<ResetCodeError, "RESET_RATE_LIMITED" | "RESET_REQUEST_INVALID"> };

/** صف طلب الاستعادة كما تقرؤه الخطوتان الثانية والثالثة. */
type ResetCodeRow = Database["public"]["Tables"]["password_reset_codes"]["Row"];

/**
 * نوع خانة حد المعدّل: الطلب (لكل IP)، والإرسال (لكل بصمة معرّف، حدّ ظاهر)،
 * والتسليم لحساب حقيقي (لكل مستخدم، حدّ خفي).
 */
type ResetSlotKind = "request" | "send" | "user_send";

/** رمز التدقيق حين يبلغ الحساب الحقيقي حدّه الخفي فيُتخطّى التسليم. */
const ACCOUNT_RATE_LIMITED = "ACCOUNT_RATE_LIMITED";

/**
 * يحجز خانة في حدود المعدّل (D5)، ويعيد true عند السماح.
 */
async function reserveSlot(
  db: SupabaseClient<Database>,
  kind: ResetSlotKind,
  accountKey: string,
  clientIp: string | null,
): Promise<boolean> {
  const { data, error } = await db.rpc("reserve_password_reset_slot", {
    p_kind: kind,
    p_account_key: accountKey,
    p_client_ip: clientIp,
  });
  if (error) throw new Error(`reserve_password_reset_slot failed: ${error.message}`);
  return data === "allowed";
}

/**
 * يكتب صف تدقيق لحدث استعادة دون أي رمز أو معرّف مكتوب.
 *
 * The client IP goes into `p_after` because the audit table's own IP column
 * is written only for `service_role` callers. An audit failure is logged and
 * never fails the step: the reset itself is the user's goal.
 */
async function auditReset(
  db: SupabaseClient<Database>,
  action: string,
  userId: string,
  after: Record<string, Json>,
  failureCode?: string,
): Promise<void> {
  const { error } = await db.rpc("write_audit", {
    p_action: action,
    p_entity_type: "user",
    p_entity_id: userId,
    p_before: null,
    p_after: after,
    p_result: failureCode ? "failure" : "success",
    p_error_code: failureCode ?? null,
  });
  if (error) console.error(`[password-reset] ${action} audit failed:`, error.message);
}

/**
 * الخطوة الأولى: يحلّ المعرّف داخل شركة المضيف ويعيد طلباً ووجهات مخفية حقيقية أو وهمية.
 *
 * A real account with no usable destination is answered as a decoy too: its
 * row carries no user id, so nothing can ever be sent or verified for it,
 * while the screen looks exactly like any other answer.
 */
export async function startResetCode(
  context: ResetCodeContext,
  input: { identifier: string; audience: ResetAudience },
): Promise<StartResetCodeResult> {
  return withResponseFloor(
    "start",
    async () => {
      const { company, clientIp } = context;
      const db = companyClient(company.id);
      const identifierHash = hashResetIdentifier(
        `${company.id}:${input.audience}`,
        input.identifier,
      );
      if (!(await reserveSlot(db, "request", identifierHash, clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }

      const channels = await loadCompanyResetChannels(db, company.id);
      const account = await loadResetAccount(db, input.identifier, input.audience);
      const destinations = account ? accountDestinations(account, channels) : [];
      const isReal = account !== null && destinations.length > 0;
      const masked = isReal
        ? destinations.map(({ channel, masked: hint }) => ({ channel, masked: hint }))
        : decoyChannels(identifierHash, input.identifier, enabledResetChannels(channels));

      const { data, error } = await db
        .from("password_reset_codes")
        .insert({
          company_id: company.id,
          user_id: isReal ? account.id : null,
          audience: input.audience,
          identifier_hash: identifierHash,
          client_ip: clientIp,
        })
        .select("id")
        .single();
      if (error) throw new Error(`password_reset_codes insert failed: ${error.message}`);
      return { ok: true as const, requestId: data.id, channels: masked };
    },
    context.clock,
  );
}

/**
 * يقرأ طلب الاستعادة الصالح للإرسال داخل شركة المضيف، أو null.
 *
 * Consumed, locked and stale requests are refused the same way as a missing
 * one: the person starts again from step 1 either way.
 */
async function loadSendableRequest(
  db: SupabaseClient<Database>,
  companyId: string,
  requestId: string,
): Promise<ResetCodeRow | null> {
  const { data, error } = await db
    .from("password_reset_codes")
    .select("*")
    .eq("company_id", companyId)
    .eq("id", requestId)
    .maybeSingle();
  if (error) throw new Error(`password_reset_codes read failed: ${error.message}`);
  if (!data || data.consumed_at || data.locked_at) return null;
  const ageMs = Date.now() - new Date(data.created_at).getTime();
  return ageMs > RESET_REQUEST_TTL_MINUTES * 60_000 ? null : data;
}

/**
 * يرسل الرمز إلى وجهة الحساب الحقيقية على القناة المختارة، ويعيد رمز فشل أو null.
 *
 * The row is updated with the new code's hash BEFORE the provider call, so a
 * code that arrives is always verifiable; a delivery that fails leaves an
 * unusable hash behind, which is harmless.
 */
async function deliverRealCode(
  db: SupabaseClient<Database>,
  company: RequestCompany,
  row: ResetCodeRow & { user_id: string },
  channel: ResetChannel,
): Promise<string | null> {
  const profile = await loadResetAccountById(db, row.user_id, row.audience as ResetAudience);
  if (!profile) return "ACCOUNT_UNAVAILABLE";
  const channels = await loadCompanyResetChannels(db, company.id);
  const destination = accountDestinations(profile, channels).find((d) => d.channel === channel);
  if (!destination) return "CHANNEL_UNAVAILABLE";

  const code = generateResetCode();
  await markSent(db, row, channel, destination.masked, hashResetCode(row.id, code));
  try {
    if (channel === "email") {
      await sendResetCodeEmail(company.id, {
        to: destination.address,
        locale: profile.locale,
        code,
      });
    } else if (channels.whatsapp) {
      const branding = await readPublicBranding();
      await sendResetCodeWhatsApp(db, channels.whatsapp, {
        to: destination.address,
        locale: profile.locale,
        code,
        senderName: brandNameFor(branding, profile.locale),
      });
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[password-reset] ${channel} delivery failed:`, redactResetCode(message, code));
    return "DELIVERY_FAILED";
  }
}

/**
 * يسجّل إرسالاً على الطلب: القناة، والوجهة المخفية، وبصمة الرمز إن وُجدت، والصلاحية.
 *
 * Decoy rows get the same writes minus the hash, so their state after a send
 * is indistinguishable from a real row's and a verify fails the same way.
 */
async function markSent(
  db: SupabaseClient<Database>,
  row: ResetCodeRow,
  channel: ResetChannel,
  destinationHint: string | null,
  codeHash: string | null,
): Promise<void> {
  const now = Date.now();
  const { error } = await db
    .from("password_reset_codes")
    .update({
      channel,
      destination_hint: destinationHint,
      code_hash: codeHash,
      expires_at: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      last_sent_at: new Date(now).toISOString(),
      sends: row.sends + 1,
    })
    .eq("company_id", row.company_id)
    .eq("id", row.id);
  if (error) throw new Error(`password_reset_codes update failed: ${error.message}`);
}

/**
 * الخطوة الثانية: يرسل رمزاً جديداً على القناة المختارة ويعيد الإقرار نفسه دائماً.
 *
 * Real send, decoy and delivery failure all answer `{ ok: true }` after the
 * same response floor (B6, D4); a failure is logged and audited server-side
 * only. Only a missing request and the rate limit are told apart, and both
 * are as true for a decoy as for a real account: the visible limit is keyed
 * on the identifier hash, which a decoy has exactly like a real request.
 * Keying it on the user id instead would let anyone spend a real account's
 * sends under one identifier and watch `RESET_RATE_LIMITED` appear under
 * another, which a decoy never shows. The per-user cap still holds, but
 * hidden: once spent, the real request answers `{ ok: true }` and nothing is
 * delivered.
 */
export async function sendResetCode(
  context: ResetCodeContext,
  input: { requestId: string; channel: ResetChannel },
): Promise<SendResetCodeResult> {
  return withResponseFloor(
    "send",
    async () => {
      const { company, clientIp } = context;
      const db = companyClient(company.id);
      const row = await loadSendableRequest(db, company.id, input.requestId);
      if (!row) return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };

      if (!(await reserveSlot(db, "send", row.identifier_hash, clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }

      if (!row.user_id) {
        await markSent(db, row, input.channel, null, null);
        return { ok: true as const };
      }

      const failure = (await reserveSlot(db, "user_send", row.user_id, clientIp))
        ? await deliverRealCode(db, company, { ...row, user_id: row.user_id }, input.channel)
        : ACCOUNT_RATE_LIMITED;
      await auditReset(
        db,
        "auth.password_reset.request",
        row.user_id,
        { channel: input.channel, client_ip: clientIp },
        failure ?? undefined,
      );
      return { ok: true as const };
    },
    context.clock,
  );
}

/**
 * يقرأ حالة الطلب قبل التحقق، ليُعرف هل أقفلته هذه المحاولة تحديداً.
 */
async function loadRequestState(db: SupabaseClient<Database>, companyId: string, id: string) {
  const { data, error } = await db
    .from("password_reset_codes")
    .select("user_id, audience, channel, locked_at")
    .eq("company_id", companyId)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`password_reset_codes read failed: ${error.message}`);
  return data;
}

/**
 * ينهي الحساب بعد تغيير كلمة المرور: الجلسات، ووسم التغيير الإجباري، والروابط المفتوحة.
 *
 * The password has already changed, so a failure here must not turn the
 * answer into an error (D7): it is logged and reported to the caller, which
 * audits the success with `cleanup_failed: true`.
 */
async function cleanUpAfterReset(
  db: SupabaseClient<Database>,
  companyId: string,
  userId: string,
): Promise<boolean> {
  let failed = false;
  const steps: Array<[string, () => Promise<unknown>]> = [
    [
      "session revoke",
      async () => {
        const signedOut = await signOutAuthUser(userId);
        if (signedOut.error) throw new Error(signedOut.error.message);
      },
    ],
    ["flag clear", () => clearMustChangePassword(db, userId)],
    ["token revoke", () => revokeOpenTokens(db, companyId, userId, null)],
  ];
  for (const [label, step] of steps) {
    try {
      await step();
    } catch (error) {
      failed = true;
      console.error(`[password-reset] ${label} after reset failed:`, error);
    }
  }
  return failed;
}

/**
 * الخطوة الثالثة: يتحقق من الرمز ذرياً ثم يضع كلمة المرور الجديدة بترتيب D7.
 *
 * Every refusal of the code (wrong, expired, locked, consumed, decoy) is the
 * one `RESET_CODE_INVALID`, so the screen always offers "request a new code".
 * A definitive GoTrue rejection gives the consume back; an ambiguous outcome
 * keeps it and holds the user for a few minutes.
 */
export async function confirmResetCode(
  context: ResetCodeContext,
  input: { requestId: string; code: string; newPassword: string },
): Promise<ConfirmResetCodeResult> {
  const { company, clientIp } = context;
  const db = companyClient(company.id);
  const before = await loadRequestState(db, company.id, input.requestId);
  if (!before) return { ok: false, error: "RESET_CODE_INVALID" };

  const consumed = await db.rpc("consume_password_reset_code", {
    p_id: input.requestId,
    p_code_hash: hashResetCode(input.requestId, input.code),
  });
  if (consumed.error) {
    throw new Error(`consume_password_reset_code failed: ${consumed.error.message}`);
  }
  const result = (consumed.data ?? [])[0];
  if (result?.status === "held") return { ok: false, error: "RESET_HELD" };
  if (result?.status !== "ok" || !result.user_id) {
    if (result?.status === "locked" && !before.locked_at && before.user_id) {
      await auditReset(db, "auth.password_reset.lockout", before.user_id, { client_ip: clientIp });
    }
    return { ok: false, error: "RESET_CODE_INVALID" };
  }

  const userId = result.user_id;
  const via = before.channel ?? "email";
  const outcome = await updatePasswordWithOutcome(() =>
    updateAuthUserById(userId, { password: input.newPassword }),
  );
  if (outcome.kind === "rejected") {
    const restored = await db.rpc("unconsume_password_reset_code", { p_id: input.requestId });
    if (restored.error)
      console.error("unconsume_password_reset_code failed:", restored.error.message);
    return { ok: false, error: "RESET_PASSWORD_REJECTED" };
  }
  if (outcome.kind === "ambiguous") {
    console.error("[password-reset] ambiguous password update:", outcome.message);
    await holdAmbiguousReset(db, userId, via === "whatsapp" ? "whatsapp" : "email");
    return { ok: false, error: "RESET_FAILED" };
  }

  const recorded = await db.rpc("record_password_reset_success", { p_user_id: userId });
  if (recorded.error) {
    console.error("record_password_reset_success failed:", recorded.error.message);
  }
  const cleanupFailed = await cleanUpAfterReset(db, company.id, userId);
  await auditReset(db, "auth.password_reset.success", userId, {
    via,
    client_ip: clientIp,
    ...(cleanupFailed ? { cleanup_failed: true } : {}),
  });
  return { ok: true, portalAccount: before.audience === "renter" };
}
