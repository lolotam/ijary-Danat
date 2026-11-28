import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { parseServerInput } from "@/lib/parseServerInput";
import { rateLimitPublicForm } from "@/lib/publicFormGuard";
import { writePlatformAudit } from "@/platform/audit";
import { signOutAuthUser } from "@/platform/authAdmin.server";
import {
  readPlatformAdminEmail,
  revokeOpenPlatformResetCodes,
  updatePlatformAdminPassword,
  verifyPlatformAdminPassword,
} from "@/platform/platformPassword.server";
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
  | { ok: false; reason: "wrong_password" | "rate_limited" };

/**
 * يغيّر كلمة مرور مشرف المنصة بعد التحقق من هويته ومستوى `aal2` وكلمة المرور الحالية،
 * ثم يُسجّل الحدث في سجل تدقيق المنصة دون أي كلمات مرور ويُنهي جلساته.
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

    const email = await readPlatformAdminEmail(userId);
    const verified = await verifyPlatformAdminPassword(email, data.currentPassword);
    if (!verified) {
      await writePlatformAudit({
        action: "platform_admin.password_change_failed",
        entity: "platform_admin",
        entityId: userId,
        actorId: userId,
        after: { reason: "wrong_password" },
      });
      return { ok: false, reason: "wrong_password" };
    }

    await updatePlatformAdminPassword(userId, data.newPassword);

    await writePlatformAudit({
      action: "platform_admin.password_changed",
      entity: "platform_admin",
      entityId: userId,
      actorId: userId,
      after: { sessionsRevoked: "pending" },
    });

    let sessionsRevoked = true;
    try {
      const { error: signOutError } = await signOutAuthUser(userId);
      if (signOutError) {
        sessionsRevoked = false;
        console.error(
          "Failed to revoke platform admin sessions after password change:",
          signOutError.message,
        );
      }
    } catch (signOutErr) {
      sessionsRevoked = false;
      console.error(
        "Failed to revoke platform admin sessions after password change:",
        signOutErr instanceof Error ? signOutErr.message : String(signOutErr),
      );
    }

    // Reset codes issued before the change must not set the password again.
    // The password already changed, so a failure is logged, never returned.
    try {
      await revokeOpenPlatformResetCodes(userId);
    } catch (revokeErr) {
      console.error(
        "Failed to revoke platform admin reset codes after password change:",
        revokeErr instanceof Error ? revokeErr.message : String(revokeErr),
      );
    }

    return { ok: true, sessionsRevoked };
  });
