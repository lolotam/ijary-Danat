import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { getRequestHostResolution } from "@/company/requestCompany.server";
import { assertNotSupportSession } from "@/company/supportSessionGuard";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normaliseRecoveryCode,
  readRecoveryPepper,
} from "@/lib/mfaRecoveryCode.server";
import { parseServerInput } from "@/lib/parseServerInput";
import { rateLimitPublicForm } from "@/lib/publicFormGuard";
import { writePlatformAudit } from "@/platform/audit";
import {
  authenticateBearerUserAal1,
  consumePlatformRecoveryCode,
  deleteAllAuthFactors,
  deleteAllPlatformRecoveryCodes,
  isActivePlatformAdmin,
  replacePlatformRecoveryCodes,
  restorePlatformRecoveryCode,
} from "@/platform/mfaFactorsAdmin.server";
import {
  hasVerifiedTotpFactor,
  isFactorOwnershipUnproven,
} from "@/platform/platformMfaSettings.server";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

const redeemPlatformRecoveryCodeSchema = z.object({
  code: z.string().trim().min(1).max(64),
});

/**
 * نتيجة إنشاء رموز استعادة جديدة لمشرف المنصة.
 *
 * The refusal carries a reason instead of a code list: a session that cannot
 * prove it still holds the authenticator app gets no codes at all.
 */
export type RegeneratePlatformMfaRecoveryCodesResult =
  | { codes: string[] }
  | { ok: false; reason: "reverify_required" };

/**
 * يولّد 10 رموز استرداد جديدة لمشرف المنصة بعد حذف جميع رموزه السابقة، ويتطلب تحقق `requirePlatformAdmin`.
 *
 * Recovery codes are the way back into an account that lost its phone, so
 * minting them needs the same proof of ownership as deleting the factor: a
 * verified factor belongs to the owner, and only the owner can prove he still
 * holds the authenticator app. Without that proof a password-only session
 * could mint codes, redeem one of them — which wipes every factor — and then
 * enrol a factor of its own, locking the owner out of the panel.
 */
export const regeneratePlatformMfaRecoveryCodes = createServerFn({ method: "POST" }).handler(
  async (): Promise<RegeneratePlatformMfaRecoveryCodesResult> => {
    const { userId } = await requirePlatformAdmin();
    assertNotSupportSession(null);

    const hasFactor = await hasVerifiedTotpFactor(userId);
    if (isFactorOwnershipUnproven(hasFactor)) {
      return { ok: false, reason: "reverify_required" };
    }

    const pepper = readRecoveryPepper();
    const codes = generateRecoveryCodes(10);
    const codeHashes = codes.map((code) => hashRecoveryCode(normaliseRecoveryCode(code), pepper));

    await replacePlatformRecoveryCodes(userId, codeHashes);

    await writePlatformAudit({
      action: "mfa_recovery_codes.regenerated",
      entity: "platform_mfa_recovery_codes",
      entityId: userId,
      actorId: userId,
      after: { count: codes.length },
    });

    return { codes };
  },
);

/**
 * يستهلك رمز استرداد واحداً لمشرف المنصة على مضيف لوحة المنصة عند مستوى `aal1` ويزيل عوامل التحقق الثنائي.
 *
 * Only redeemable on `platform_admin` host and only for an active `platform_admins` row.
 */
export const redeemPlatformMfaRecoveryCode = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(redeemPlatformRecoveryCodeSchema, data))
  .handler(async ({ data }) => {
    if (getRequestHostResolution()?.kind !== "platform_admin") {
      return { ok: false as const, reason: "invalid" as const };
    }

    const { userId } = await authenticateBearerUserAal1();
    const isAdmin = await isActivePlatformAdmin(userId);
    if (!isAdmin) {
      return { ok: false as const, reason: "invalid" as const };
    }

    if (rateLimitPublicForm("platform-mfa-recovery", userId)) {
      try {
        await writePlatformAudit({
          action: "mfa_recovery_codes.failed",
          entity: "platform_mfa_recovery_codes",
          entityId: userId,
          actorId: userId,
          after: { count: 1, reason: "rate_limited" },
        });
      } catch (auditErr) {
        console.error(
          "Failed to write platform MFA recovery rate-limited audit:",
          auditErr instanceof Error ? auditErr.message : String(auditErr),
        );
      }
      return { ok: false as const, reason: "rate_limited" as const };
    }

    const normalised = normaliseRecoveryCode(data.code);
    if (!normalised) {
      await writePlatformAudit({
        action: "mfa_recovery_codes.failed",
        entity: "platform_mfa_recovery_codes",
        entityId: userId,
        actorId: userId,
        after: { count: 1 },
      });
      return { ok: false as const, reason: "invalid" as const };
    }

    const codeHash = hashRecoveryCode(normalised, readRecoveryPepper());
    const consumedId = await consumePlatformRecoveryCode(userId, codeHash);
    if (!consumedId) {
      await writePlatformAudit({
        action: "mfa_recovery_codes.failed",
        entity: "platform_mfa_recovery_codes",
        entityId: userId,
        actorId: userId,
        after: { count: 1 },
      });
      return { ok: false as const, reason: "invalid" as const };
    }

    try {
      await deleteAllAuthFactors(userId);
    } catch (error) {
      try {
        await restorePlatformRecoveryCode(consumedId);
      } catch (restoreErr) {
        console.error(
          "Failed to restore platform MFA recovery code after factor deletion failure:",
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
        );
      }
      throw error;
    }

    try {
      await deleteAllPlatformRecoveryCodes(userId);
    } catch (cleanupErr) {
      console.error(
        "Failed to delete remaining platform MFA recovery codes after factor removal:",
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      );
    }

    try {
      await writePlatformAudit({
        action: "mfa_recovery_codes.used",
        entity: "platform_mfa_recovery_codes",
        entityId: userId,
        actorId: userId,
        after: { count: 1 },
      });
    } catch (auditErr) {
      console.error(
        "Failed to write platform MFA recovery used audit:",
        auditErr instanceof Error ? auditErr.message : String(auditErr),
      );
    }

    return { ok: true as const };
  });
