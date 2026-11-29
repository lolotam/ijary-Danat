import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  PASSWORD_WRITE_BUSY,
  PasswordWriteBusyError,
  writePasswordUnderReservation,
} from "@/auth/passwordWrite.server";
import { RESET_CLEANUP_FAILED } from "@/auth/passwordWriteCodes";
import { companyClient } from "@/company/companyClient.server";
import { requireRequestCompany } from "@/company/requestCompany.server";
import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { assertProfileInCompany } from "@/fns/passwordResetAccount.server";
import {
  companyPasswordWriteStore,
  reserveCompanyPasswordWrite,
} from "@/fns/passwordWriteStore.server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { parseServerInput } from "@/lib/parseServerInput";
import { signOutAuthUser, updateAuthUserById } from "@/platform/authAdmin.server";

const changeOwnPasswordSchema = z.object({
  password: z.string().min(8).max(128),
});

/**
 * يغيّر كلمة مرور المستخدم المسجّل نفسه عبر مسار GoTrue الإداري تحت حجز الكتابة (D7)،
 * ويرفض ذلك أثناء جلسة الدعم الفني أو لحساب لا ينتمي إلى شركة المضيف.
 *
 * T201 F1: the portal used to call `supabase.auth.updateUser` from the browser,
 * which is GoTrue's `PUT /auth/v1/user`. GoTrue accepts any JWT signed with the
 * project secret there, so a support-session token could change the renter's
 * password and keep access after the session ended. The change now runs here,
 * where `assertNotSupportSession` sees the token's `impersonator` claim, and
 * the gateway refuses direct `PUT /auth/v1/user` (see `deploy/ijary/README.md`).
 * The caller's profile is bound to the request company before any write (a
 * mismatch reads as not signed in). The write is reserved first, so it never
 * races a recovery of the same account (`PASSWORD_WRITE_BUSY`), and the
 * finalize closes every open reset link and code before the reservation ends.
 * A failed finalize never reads as plain success: the change stands, and the
 * answer carries the fixed `RESET_CLEANUP_FAILED` warning.
 */
export const changeOwnPassword = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseServerInput(changeOwnPasswordSchema, data))
  .handler(async ({ data, context }) => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    const { userId } = context as { userId: string };
    const company = requireRequestCompany();
    const db = companyClient(company.id);
    await assertProfileInCompany(db, company.id, userId);

    let attempt;
    try {
      attempt = await reserveCompanyPasswordWrite(db, userId);
    } catch (error) {
      if (error instanceof PasswordWriteBusyError) {
        return { ok: false as const, error: PASSWORD_WRITE_BUSY };
      }
      throw error;
    }
    let written;
    try {
      written = await writePasswordUnderReservation(
        companyPasswordWriteStore(db, attempt),
        () => updateAuthUserById(userId, { password: data.password }),
        {
          scope: "renter-password-change",
          signOutOnAmbiguous: () => signOutAuthUser(userId),
        },
      );
    } catch (error) {
      if (error instanceof PasswordWriteBusyError) {
        return { ok: false as const, error: PASSWORD_WRITE_BUSY };
      }
      throw error;
    }
    if (written.kind === "ambiguous") throw new Error("PASSWORD_UPDATE_AMBIGUOUS");
    if (written.kind === "rejected") throw new Error(written.message);
    if (written.revokeFailed) {
      console.error(`[renter-password-change] ${RESET_CLEANUP_FAILED}`);
      return { ok: true as const, warning: RESET_CLEANUP_FAILED };
    }
    return { ok: true as const };
  });
