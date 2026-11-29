import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { parseServerInput } from "@/lib/parseServerInput";
import { writePlatformAudit } from "@/platform/audit";
import {
  deleteAllAuthFactors,
  deleteAllPlatformRecoveryCodes,
} from "@/platform/mfaFactorsAdmin.server";
import {
  hasVerifiedTotpFactor,
  isFactorOwnershipUnproven,
  readPlatformMfaEnabled,
  writePlatformMfaEnabled,
} from "@/platform/platformMfaSettings.server";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

const disablePlatformMfaSchema = z.object({
  keepFactor: z.boolean(),
});

const enablePlatformMfaSchema = z.object({
  mode: z.enum(["restore", "new"]),
});

/** حالة التحقق بخطوتين لمشرف المنصة ووجود عامل مؤكَّد محفوظ. */
export interface PlatformMfaStatus {
  enabled: boolean;
  hasVerifiedFactor: boolean;
}

/** نتيجة إيقاف التحقق بخطوتين لمشرف المنصة. */
export type DisablePlatformMfaResult = { ok: true } | { ok: false; reason: "reverify_required" };

/** نتيجة إعادة تفعيل التحقق بخطوتين لمشرف المنصة. */
export type EnablePlatformMfaResult =
  | { ok: true; enrolRequired: boolean }
  | { ok: false; reason: "no_kept_factor" | "reverify_required" };

/**
 * يعيد حالة التحقق بخطوتين الحالية لمشرف المنصة وما إذا كان لديه عامل TOTP مؤكَّد.
 */
export const getPlatformMfaStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<PlatformMfaStatus> => {
    const { userId } = await requirePlatformAdmin();
    assertNotSupportSession(null);

    const [enabled, hasVerifiedFactor] = await Promise.all([
      readPlatformMfaEnabled(userId),
      hasVerifiedTotpFactor(userId),
    ]);

    return { enabled, hasVerifiedFactor };
  },
);

/**
 * يوقف التحقق بخطوتين لمشرف المنصة، مع خيار الإبقاء على العامل الحالي أو حذف
 * العوامل ورموز الاسترداد نهائياً.
 *
 * A verified factor is the owner's property, so the session has to prove it
 * still holds the authenticator app before the factor goes or the panel stops
 * demanding a second one.
 */
export const disablePlatformMfa = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(disablePlatformMfaSchema, data))
  .handler(async ({ data }): Promise<DisablePlatformMfaResult> => {
    const { userId } = await requirePlatformAdmin();
    assertNotSupportSession(null);

    const hasFactor = await hasVerifiedTotpFactor(userId);
    if (isFactorOwnershipUnproven(hasFactor)) {
      return { ok: false, reason: "reverify_required" };
    }

    // The audit row and the flag come before the irreversible deletion: a
    // factor that is gone cannot be un-deleted, so the trace must exist first.
    await writePlatformAudit({
      action: "platform_admin.mfa_disabled",
      entity: "platform_admin",
      entityId: userId,
      actorId: userId,
      after: { keepFactor: data.keepFactor },
    });

    await writePlatformMfaEnabled(userId, false);

    if (!data.keepFactor) {
      await deleteAllAuthFactors(userId);
      await deleteAllPlatformRecoveryCodes(userId);
    }

    return { ok: true };
  });

/**
 * يعيد تفعيل التحقق بخطوتين لمشرف المنصة إما باسترجاع العامل المحفوظ بعد تحقق حديث
 * أو بحذف العوامل القديمة لبدء تسجيل عامل جديد.
 */
export const enablePlatformMfa = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(enablePlatformMfaSchema, data))
  .handler(async ({ data }): Promise<EnablePlatformMfaResult> => {
    const { userId } = await requirePlatformAdmin();
    assertNotSupportSession(null);

    const hasFactor = await hasVerifiedTotpFactor(userId);

    if (data.mode === "restore") {
      if (!hasFactor) {
        return { ok: false, reason: "no_kept_factor" };
      }

      if (isFactorOwnershipUnproven(hasFactor)) {
        return { ok: false, reason: "reverify_required" };
      }

      await writePlatformAudit({
        action: "platform_admin.mfa_enabled",
        entity: "platform_admin",
        entityId: userId,
        actorId: userId,
        after: { mode: data.mode },
      });

      await writePlatformMfaEnabled(userId, true);

      return { ok: true, enrolRequired: false };
    }

    // "New" deletes the owner's factor, so it needs the same fresh proof as
    // restore — unless there is no factor left to wipe.
    if (isFactorOwnershipUnproven(hasFactor)) {
      return { ok: false, reason: "reverify_required" };
    }

    // The audit row and the flag come before the irreversible deletion: a
    // factor that is gone cannot be un-deleted, so the trace must exist first.
    await writePlatformAudit({
      action: "platform_admin.mfa_enabled",
      entity: "platform_admin",
      entityId: userId,
      actorId: userId,
      after: { mode: data.mode },
    });

    await writePlatformMfaEnabled(userId, true);

    await deleteAllAuthFactors(userId);
    await deleteAllPlatformRecoveryCodes(userId);

    return { ok: true, enrolRequired: true };
  });
