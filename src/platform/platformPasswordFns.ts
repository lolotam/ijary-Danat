import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  PasswordWriteBusyError,
  releaseReservationQuietly,
  writePasswordUnderReservation,
} from "@/auth/passwordWrite.server";
import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { parseServerInput } from "@/lib/parseServerInput";
import { rateLimitPublicForm } from "@/lib/publicFormGuard";
import { writePlatformAudit } from "@/platform/audit";
import { signOutAuthUser } from "@/platform/authAdmin.server";
import {
  readPlatformAdminEmail,
  updatePlatformAdminPassword,
  verifyPlatformAdminPassword,
} from "@/platform/platformPassword.server";
import {
  platformPasswordWriteStore,
  reservePlatformPasswordWrite,
} from "@/platform/platformPasswordWriteStore.server";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

const changePlatformPasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: z.string().min(8).max(128),
  })
  .refine((values) => values.newPassword !== values.currentPassword, {
    path: ["newPassword"],
    message: "New password must differ from current password",
  });

/** نتيجة محاولة تغيير كلمة مرور مشرف المنصة. */
export type ChangePlatformPasswordResult =
  | { ok: true; sessionsRevoked: boolean }
  | { ok: false; reason: "wrong_password" | "rate_limited" | "busy" };

/**
 * يغيّر كلمة مرور مشرف المنصة بعد التحقق من هويته ومستوى `aal2` (ما دام التحقق
 * بخطوتين مفعّلاً) وكلمة المرور الحالية، تحت حجز كتابة كلمة المرور (D7)، ثم يُسجّل
 * الحدث في سجل تدقيق المنصة دون أي كلمات مرور ويُنهي جلساته.
 *
 * The write is reserved FIRST: a recovery or another change of the same
 * admin in flight answers `busy` and writes nothing. The current password is
 * then checked under that reservation, so no recovery can change it between
 * the check and the write; a wrong password releases the reservation.
 *
 * Note: access tokens already issued stay valid until they expire because
 * `revoke_user_sessions` revokes refresh tokens only.
 */
export const changePlatformAdminPassword = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(changePlatformPasswordSchema, data))
  .handler(async ({ data }): Promise<ChangePlatformPasswordResult> => {
    const { userId } = await requirePlatformAdmin();
    assertNotSupportSession(null);

    // Counts every attempt, not only wrong ones, on purpose to also slow down guessing.
    if (rateLimitPublicForm("platform-password-change", userId)) {
      return { ok: false, reason: "rate_limited" };
    }

    let attempt;
    try {
      attempt = await reservePlatformPasswordWrite(userId);
    } catch (error) {
      if (error instanceof PasswordWriteBusyError) return { ok: false, reason: "busy" };
      throw error;
    }
    const store = platformPasswordWriteStore(attempt);

    let verified: boolean;
    try {
      const email = await readPlatformAdminEmail(userId);
      verified = await verifyPlatformAdminPassword(email, data.currentPassword);
    } catch (error) {
      await releaseReservationQuietly(store, "platform-password-change");
      throw error;
    }
    if (!verified) {
      await releaseReservationQuietly(store, "platform-password-change");
      await writePlatformAudit({
        action: "platform_admin.password_change_failed",
        entity: "platform_admin",
        entityId: userId,
        actorId: userId,
        after: { reason: "wrong_password" },
      });
      return { ok: false, reason: "wrong_password" };
    }

    // Finalize (revoke open reset codes, then release this attempt) runs
    // before anything else, so a failed sign-out can never skip it.
    let written;
    try {
      written = await writePasswordUnderReservation(
        store,
        () => updatePlatformAdminPassword(userId, data.newPassword),
        {
          scope: "platform-password-change",
          signOutOnAmbiguous: () => signOutAuthUser(userId),
        },
      );
    } catch (error) {
      if (error instanceof PasswordWriteBusyError) return { ok: false, reason: "busy" };
      throw error;
    }
    if (written.kind === "ambiguous") {
      throw new Error("password update failed: PASSWORD_UPDATE_AMBIGUOUS");
    }
    if (written.kind === "rejected") throw new Error(written.message);

    // The password changed: the sign-out comes first and the audit after it,
    // so a failed audit write can neither fail the change nor skip the sweep.
    let sessionsRevoked = true;
    try {
      const { error: signOutError } = await signOutAuthUser(userId);
      if (signOutError) sessionsRevoked = false;
    } catch {
      sessionsRevoked = false;
    }
    if (!sessionsRevoked) console.error("[platform-password-change] SESSION_REVOKE_FAILED");

    try {
      await writePlatformAudit({
        action: "platform_admin.password_changed",
        entity: "platform_admin",
        entityId: userId,
        actorId: userId,
        after: {
          sessionsRevoked,
          ...(written.revokeFailed ? { cleanup_failed: true } : {}),
        },
      });
    } catch {
      console.error("[platform-password-change] PLATFORM_AUDIT_FAILED");
    }

    return { ok: true, sessionsRevoked };
  });
