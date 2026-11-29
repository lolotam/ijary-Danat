import type { SupabaseClient } from "@supabase/supabase-js";

import {
  decoyChannels,
  generateResetCode,
  hashResetCode,
  hashResetIdentifier,
  identifierHints,
  RESET_REQUEST_TTL_MINUTES,
  runWithinDeadline,
  withResponseFloor,
  type FloorClock,
  type MaskedChannel,
  type ResetChannel,
} from "@/auth/passwordResetCode.server";
import { type ResetSendClaim, resetSendClaimOutcome } from "@/auth/passwordResetClaim.server";
import {
  PasswordPermitFailedError,
  PasswordWriteBusyError,
  writePasswordUnderReservation,
} from "@/auth/passwordWrite.server";
import { companyClient } from "@/company/companyClient.server";
import type { RequestCompany } from "@/company/requestCompany.server";
import { auditAmbiguousReset, cleanUpAfterReset } from "@/fns/passwordResetAccount.server";
import {
  accountDestinations,
  enabledResetChannels,
  loadCompanyResetChannel,
  loadCompanyResetChannels,
  loadResetAccount,
  loadResetAccountById,
  type ResetAudience,
} from "@/fns/passwordResetDestinations.server";
import {
  redactResetCode,
  refundResetWhatsAppQuota,
  reserveResetWhatsAppQuota,
  sendResetCodeEmail,
  prepareResetCodeWhatsApp,
} from "@/fns/passwordResetSenders.server";
import { companyPasswordWriteStore } from "@/fns/passwordWriteStore.server";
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
        ? identifierHints(
            input.identifier,
            destinations.map(({ channel }) => channel),
          )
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
 * يقرأ طلب الاستعادة الحديث داخل شركة المضيف، أو null للمفقود أو القديم.
 *
 * A consumed or locked request is still returned: the send step answers it
 * like a decoy (same visible limit, same acknowledgement, no delivery), so
 * "this request was already used" is never told apart from "this request
 * belongs to nobody". The atomic claim refuses to write to it, and the
 * consume refuses it on its own, so verification stays fail-closed.
 */
async function loadRecentRequest(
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
  if (!data) return null;
  const ageMs = Date.now() - new Date(data.created_at).getTime();
  return ageMs > RESET_REQUEST_TTL_MINUTES * 60_000 ? null : data;
}

/**
 * يحجز الإرسال على الطلب ذرّياً ويكتب حالته: القناة، وبصمة الرمز إن وُجدت، والصلاحية.
 *
 * Compare-and-set on `sends`, `consumed_at` and `locked_at`: of two concurrent
 * sends for one request only one row update matches, so only its caller
 * delivers; the loser answers the same `{ ok: true }` and sends nothing.
 * Decoys, real sends and a first send skipped by the hidden cap all write
 * the same columns (the hash aside), so the row state never tells them apart.
 * `destination_hint` stays null: the screen's hint comes from the typed
 * identifier, and the stored contact is never masked into the database.
 * A new hash is refused by the database while a password write of the user
 * is in flight (`guard_password_reset_code`, 350): nothing is written, so the
 * request stays pending and a later resend works.
 */
async function claimSend(
  db: SupabaseClient<Database>,
  row: ResetCodeRow,
  channel: ResetChannel,
  codeHash: string | null,
): Promise<ResetSendClaim> {
  const now = Date.now();
  const { data, error } = await db
    .from("password_reset_codes")
    .update({
      channel,
      destination_hint: null,
      code_hash: codeHash,
      expires_at: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      last_sent_at: new Date(now).toISOString(),
      sends: row.sends + 1,
    })
    .eq("company_id", row.company_id)
    .eq("id", row.id)
    .eq("sends", row.sends)
    .is("consumed_at", null)
    .is("locked_at", null)
    .select("id");
  return resetSendClaimOutcome("password_reset_codes", error, data);
}

/**
 * يحجز إرسالاً متخطّى (الحدّ الخفي، أو حساب أو قناة لم تعد صالحة) دون أن يمسّ رمزاً سابقاً.
 *
 * A skipped resend must not destroy a code already delivered: when the request
 * holds a code, only `sends` and `last_sent_at` move (same compare-and-set),
 * and its hash, channel and expiry stay, so that code still verifies. Only a
 * request that never had a code gets the hashless placeholder, exactly as a
 * decoy does.
 */
async function claimSkippedSend(
  db: SupabaseClient<Database>,
  row: ResetCodeRow,
  channel: ResetChannel,
): Promise<boolean> {
  if (!row.code_hash) return (await claimSend(db, row, channel, null)) === "claimed";
  const { data, error } = await db
    .from("password_reset_codes")
    .update({ last_sent_at: new Date().toISOString(), sends: row.sends + 1 })
    .eq("company_id", row.company_id)
    .eq("id", row.id)
    .eq("sends", row.sends)
    .is("consumed_at", null)
    .is("locked_at", null)
    .select("id");
  if (error) throw new Error("password_reset_codes update failed");
  return (data ?? []).length === 1;
}

/**
 * يسلّم رمزاً جديداً لحساب حقيقي على القناة المختارة ويدقّق النتيجة برمز ثابت.
 *
 * Every step only a real account takes runs inside this task (hidden cap,
 * profile and eligibility recheck, the selected channel's sender, the claim,
 * the provider call), so its cost and its failures sit behind
 * `runWithinDeadline` and the caller's fixed `{ ok: true }`.
 */
async function deliverRealCode(
  db: SupabaseClient<Database>,
  company: RequestCompany,
  row: ResetCodeRow & { user_id: string },
  channel: ResetChannel,
  clientIp: string | null,
): Promise<void> {
  let failure: string | null;
  try {
    failure = await deliverIfAllowed(db, company, row, channel, clientIp);
  } catch (error) {
    console.error(`[password-reset] ${channel} send step failed:`, describeError(error));
    failure = "SEND_STEP_FAILED";
  }
  await auditReset(
    db,
    "auth.password_reset.request",
    row.user_id,
    { channel, client_ip: clientIp },
    failure ?? undefined,
  );
}

/**
 * يحجز الإرسال بالبصمة الجديدة، ويعيد رسالة واتساب المحجوزة إلى شهرها إن لم يُحجز
 * الإرسال أو رمى الحجز، فلا تُحسب رسالة لم تخرج.
 *
 * No message goes out unless the claim is won: another request may have won
 * it, a password write of the user may be in flight, or the update failed.
 * The thrown error propagates after the refund. Provider failures happen
 * after a won claim, outside this function, and are never refunded: the
 * provider may have delivered.
 */
async function claimOrRefund(
  db: SupabaseClient<Database>,
  claimNewCode: () => Promise<ResetSendClaim>,
  quotaMonth: string | null,
): Promise<ResetSendClaim> {
  let claim: ResetSendClaim;
  try {
    claim = await claimNewCode();
  } catch (error) {
    if (quotaMonth) await refundResetWhatsAppQuota(db, quotaMonth);
    throw error;
  }
  if (claim !== "claimed" && quotaMonth) await refundResetWhatsAppQuota(db, quotaMonth);
  return claim;
}

/**
 * ينفّذ خطوات التسليم الحقيقي بالترتيب ويعيد رمز فشل ثابتاً أو null عند النجاح.
 *
 * Only the selected channel is resolved. The claim writes the new hash BEFORE
 * the provider call, so a code that arrives is always verifiable; a failed
 * delivery leaves an unusable hash behind. A skipped send (hidden cap, account
 * or channel no longer eligible, WhatsApp quota spent) still claims the row
 * (`claimSkippedSend`), keeping a code already delivered: the WhatsApp quota
 * is reserved before the claim for that reason, and handed back to the month
 * it was charged to when the claim is lost to a concurrent request or refused
 * because a password write of the user is in flight (nothing is sent then).
 * The WhatsApp message (branding, template binding) is prepared before the
 * quota is reserved, so a failure there charges nothing.
 */
async function deliverIfAllowed(
  db: SupabaseClient<Database>,
  company: RequestCompany,
  row: ResetCodeRow & { user_id: string },
  channel: ResetChannel,
  clientIp: string | null,
): Promise<string | null> {
  if (!(await reserveSlot(db, "user_send", row.user_id, clientIp))) {
    await claimSkippedSend(db, row, channel);
    return ACCOUNT_RATE_LIMITED;
  }
  const profile = await loadResetAccountById(db, row.user_id, row.audience as ResetAudience);
  const channels = profile ? await loadCompanyResetChannel(db, company.id, channel) : null;
  const destination =
    profile && channels
      ? accountDestinations(profile, channels).find((d) => d.channel === channel)
      : undefined;
  if (!profile || !channels || !destination) {
    await claimSkippedSend(db, row, channel);
    return profile ? "CHANNEL_UNAVAILABLE" : "ACCOUNT_UNAVAILABLE";
  }

  const code = generateResetCode();
  const sendWhatsApp =
    channel === "whatsapp" && channels.whatsapp
      ? prepareResetCodeWhatsApp(channels.whatsapp, {
          to: destination.address,
          locale: profile.locale,
          code,
          senderName: brandNameFor(await readPublicBranding(), profile.locale),
        })
      : null;
  const quotaMonth = sendWhatsApp ? await reserveResetWhatsAppQuota(db) : null;
  if (sendWhatsApp && !quotaMonth) {
    await claimSkippedSend(db, row, channel);
    return "WHATSAPP_QUOTA_REACHED";
  }

  const claim = await claimOrRefund(
    db,
    () => claimSend(db, row, channel, hashResetCode(row.id, code)),
    quotaMonth,
  );
  if (claim !== "claimed") {
    return claim === "lost" ? "SEND_RACE_LOST" : "PASSWORD_WRITE_IN_FLIGHT";
  }
  try {
    if (channel === "email") {
      await sendResetCodeEmail(company.id, {
        to: destination.address,
        locale: profile.locale,
        code,
      });
    } else if (sendWhatsApp) {
      await sendWhatsApp();
    }
    return null;
  } catch (error) {
    console.error(
      `[password-reset] ${channel} delivery failed:`,
      redactResetCode(describeError(error), code),
    );
    return "DELIVERY_FAILED";
  }
}

/**
 * يحوّل خطأً مجهول النوع إلى نص للسجل.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * الخطوة الثانية: يرسل رمزاً جديداً على القناة المختارة ويعيد الإقرار نفسه دائماً.
 *
 * Real send, decoy, used request and delivery failure all answer `{ ok: true }`
 * after the same response floor (B6, D4); a real delivery is waited for at
 * most `RESET_DELIVERY_DEADLINE_MS`, below that floor, and finishes in the
 * background past it. Only a missing request and the rate limit are told
 * apart, and both are as true for a decoy as for a real account: the visible
 * limit is keyed on the identifier hash, which a decoy has exactly like a real
 * request. Keying it on the user id instead would let anyone spend a real
 * account's sends under one identifier and watch `RESET_RATE_LIMITED` appear
 * under another, which a decoy never shows. The per-user cap still holds, but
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
      const row = await loadRecentRequest(db, company.id, input.requestId);
      if (!row) return { ok: false as const, error: "RESET_REQUEST_INVALID" as const };

      if (!(await reserveSlot(db, "send", row.identifier_hash, clientIp))) {
        return { ok: false as const, error: "RESET_RATE_LIMITED" as const };
      }

      const userId = row.user_id;
      if (!userId || row.consumed_at || row.locked_at) {
        // Same deadline and error handling as a real send: a failed claim
        // here answers the same `{ ok: true }` after the floor, logged with a
        // fixed code, never a distinguishable error.
        await runWithinDeadline("send", () => claimSend(db, row, input.channel, null));
        return { ok: true as const };
      }
      await runWithinDeadline("send", () =>
        deliverRealCode(db, company, { ...row, user_id: userId }, input.channel, clientIp),
      );
      return { ok: true as const };
    },
    context.clock,
  );
}

/**
 * يقرأ قناة الطلب وجمهوره قبل التحقق، لتدقيق النجاح وتوجيه الشخص بعده.
 *
 * Read for every request, real or decoy, so the round trips do not depend on
 * whether an account sits behind the id.
 */
async function loadRequestState(db: SupabaseClient<Database>, companyId: string, id: string) {
  const { data, error } = await db
    .from("password_reset_codes")
    .select("audience, channel")
    .eq("company_id", companyId)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`password_reset_codes read failed: ${error.message}`);
  return data;
}

/**
 * يعيد فتح الطلب بعد رفض قاطع من GoTrue ليحاول الشخص بكلمة مرور أخرى (D7)، للمحاولة
 * التي ما زالت تملك الحجز الحيّ وحدها.
 */
async function reopenRejectedCode(
  db: SupabaseClient<Database>,
  requestId: string,
  attemptId: string,
): Promise<void> {
  const restored = await db.rpc("unconsume_password_reset_code", {
    p_id: requestId,
    p_attempt_id: attemptId,
  });
  if (restored.error) throw new Error("unconsume_password_reset_code failed");
}

/**
 * الخطوة الثالثة: يتحقق من الرمز ذرياً ثم يضع كلمة المرور الجديدة بترتيب D7.
 *
 * Every refusal of the code (wrong, expired, locked, consumed, decoy) is the
 * one `RESET_CODE_INVALID`, so the screen always offers "request a new code".
 * The lockout audit is written by the consume RPC itself, so a real request
 * and a decoy cost the same round trips here. After the consume, the order
 * is `writePasswordUnderReservation`'s: finalize first on success, reopen
 * then release on a definitive refusal, the owner-checked hold before any
 * audit on an ambiguous outcome.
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
    p_client_ip: clientIp,
  });
  if (consumed.error) throw new Error("consume_password_reset_code failed");
  const result = (consumed.data ?? [])[0];
  if (result?.status === "held") return { ok: false, error: "RESET_HELD" };
  if (result?.status !== "ok" || !result.user_id || !result.attempt_id) {
    return { ok: false, error: "RESET_CODE_INVALID" };
  }

  const userId = result.user_id;
  const attemptId = result.attempt_id;
  const via = before.channel === "whatsapp" ? "whatsapp" : "email";
  let written;
  try {
    written = await writePasswordUnderReservation(
      companyPasswordWriteStore(db, { userId, attemptId }, { clearMustChange: true }),
      () => updateAuthUserById(userId, { password: input.newPassword }),
      {
        scope: "password-reset",
        onRejected: () => reopenRejectedCode(db, input.requestId, attemptId),
        signOutOnAmbiguous: () => signOutAuthUser(userId),
      },
    );
  } catch (error) {
    // The reservation expired or was taken over before the permit: nothing
    // was written.
    if (error instanceof PasswordWriteBusyError) return { ok: false, error: "RESET_HELD" };
    // Definitive permit rejection already reopened the code and released the
    // reservation without writing anything, so no ambiguous audit is needed.
    if (error instanceof PasswordPermitFailedError) return { ok: false, error: "RESET_FAILED" };
    throw error;
  }
  if (written.kind === "rejected") return { ok: false, error: "RESET_PASSWORD_REJECTED" };
  if (written.kind === "ambiguous") {
    await auditAmbiguousReset(db, userId, via);
    return { ok: false, error: "RESET_FAILED" };
  }

  const { cleanupFailed } = await cleanUpAfterReset(db, userId);
  await auditReset(db, "auth.password_reset.success", userId, {
    via,
    client_ip: clientIp,
    ...(cleanupFailed || written.revokeFailed ? { cleanup_failed: true } : {}),
  });
  return { ok: true, portalAccount: before.audience === "renter" };
}
