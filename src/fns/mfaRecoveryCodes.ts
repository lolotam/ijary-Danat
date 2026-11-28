import type { SupabaseClient } from "@supabase/supabase-js";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";

import { companyClient } from "@/company/companyClient.server";
import { requireRequestCompany } from "@/company/requestCompany.server";
import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/database.types";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normaliseRecoveryCode,
  readRecoveryPepper,
} from "@/lib/mfaRecoveryCode.server";
import { parseServerInput } from "@/lib/parseServerInput";
import { rateLimitPublicForm } from "@/lib/publicFormGuard";
import {
  authenticateBearerUserAal1,
  deleteAllAuthFactors,
} from "@/platform/mfaFactorsAdmin.server";

const redeemRecoveryCodeSchema = z.object({
  code: z.string().trim().min(1).max(64),
});

interface PostgrestErrorLike {
  message: string;
}

interface CompanyRecoveryCodesTable {
  delete(): {
    eq(
      column: "company_id",
      value: string,
    ): {
      eq(column: "user_id", value: string): Promise<{ error: PostgrestErrorLike | null }>;
    };
  };
  insert(
    rows: Array<{ company_id: string; user_id: string; code_hash: string }>,
  ): Promise<{ error: PostgrestErrorLike | null }>;
  update(values: { used_at: string | null }): {
    eq(column: "id", value: string): Promise<{ error: PostgrestErrorLike | null }>;
    eq(
      column: "company_id",
      value: string,
    ): {
      eq(
        column: "user_id",
        value: string,
      ): {
        eq(
          column: "code_hash",
          value: string,
        ): {
          is(
            column: "used_at",
            value: null,
          ): {
            select(columns: "id"): {
              maybeSingle(): Promise<{
                data: { id: string } | null;
                error: PostgrestErrorLike | null;
              }>;
            };
          };
        };
      };
    };
  };
}

/**
 * يعيد مؤشر جدول `mfa_recovery_codes` مع تحويل محلي ضيق لحين وصول الأنواع المولَّدة.
 *
 * Generated types for `mfa_recovery_codes` land with the parent PR.
 */
function companyRecoveryCodesTable(db: SupabaseClient<Database>): CompanyRecoveryCodesTable {
  return db.from("mfa_recovery_codes" as never) as unknown as CompanyRecoveryCodesTable;
}

/**
 * يقرأ ادعاء `aal` من حمولة رمز Bearer في الطلب ويتأكد أنه `aal2`.
 *
 * `requireSupabaseAuth` sets `context.claims` to GoTrue's `data.user`, which
 * has no `aal` field. Reading the Bearer payload directly (already validated by
 * `requireSupabaseAuth`) is the single source of truth and fails closed.
 */
function assertCallerAal2(): void {
  try {
    const request = getRequest();
    const header = request.headers.get("authorization") ?? request.headers.get("Authorization");
    const token = header?.toLowerCase().startsWith("bearer ")
      ? header.slice("bearer ".length).trim()
      : "";
    const payload = token.split(".")[1];
    if (payload) {
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        aal?: unknown;
      };
      if (parsed.aal === "aal2") {
        return;
      }
    }
  } catch {
    // غياب الطلب أو فشل فك الترميز يعني غياب مستوى aal2.
  }

  throw new Error("AAL2_REQUIRED");
}

/**
 * يكتب سطراً في سجل تدقيق الشركة لأحداث رموز الاسترداد مع الاقتصار على الأعداد فقط.
 */
async function writeCompanyRecoveryAudit(
  client: SupabaseClient<Database>,
  params: {
    action:
      | "mfa_recovery_codes.regenerated"
      | "mfa_recovery_codes.used"
      | "mfa_recovery_codes.failed";
    userId: string;
    count: number;
    result: "success" | "failure";
    errorCode?: string;
    reason?: string;
  },
): Promise<void> {
  const { error } = await client.rpc("write_audit", {
    p_action: params.action,
    p_entity_type: "mfa_recovery_codes",
    // `write_audit` ignores `p_actor_id` for non-service_role callers, so `entity_id` preserves the user id.
    p_entity_id: params.userId,
    p_before: null,
    p_after: params.reason
      ? { count: params.count, reason: params.reason }
      : { count: params.count },
    p_result: params.result,
    p_error_code: params.errorCode ?? null,
  });
  if (error) {
    throw new Error(`Audit log write failed: ${error.message}`);
  }
}

/**
 * يولّد 10 رموز استرداد جديدة لمستخدم الشركة بعد حذف جميع رموزه السابقة، ويتطلب جلسة `aal2`.
 */
export const regenerateMfaRecoveryCodes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const typedContext = context as {
      supabase: SupabaseClient<Database>;
      userId: string;
      claims?: unknown;
    };
    assertNotSupportSession(typedContext.claims);
    assertCallerAal2();

    const company = requireRequestCompany();
    const pepper = readRecoveryPepper();
    const codes = generateRecoveryCodes(10);
    const codeHashes = codes.map((code) => hashRecoveryCode(normaliseRecoveryCode(code), pepper));

    const db = companyClient(company.id);
    const table = companyRecoveryCodesTable(db);

    const { error: deleteError } = await table
      .delete()
      .eq("company_id", company.id)
      .eq("user_id", typedContext.userId);
    if (deleteError) {
      throw new Error(deleteError.message);
    }

    const { error: insertError } = await table.insert(
      codeHashes.map((codeHash) => ({
        company_id: company.id,
        user_id: typedContext.userId,
        code_hash: codeHash,
      })),
    );
    if (insertError) {
      throw new Error(insertError.message);
    }

    await writeCompanyRecoveryAudit(typedContext.supabase, {
      action: "mfa_recovery_codes.regenerated",
      userId: typedContext.userId,
      count: codes.length,
      result: "success",
    });

    return { codes };
  });

/**
 * يستهلك رمز استرداد واحداً لمستخدم الشركة عند مستوى `aal1` ويزيل عوامل التحقق الثنائي الخاصة به.
 *
 * Verifies the caller belongs to the host company through `companyClient(company.id)`
 * so a code issued for company A can never unlock an account on company B's host.
 */
export const redeemMfaRecoveryCode = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseServerInput(redeemRecoveryCodeSchema, data))
  .handler(async ({ data }) => {
    const { userId } = await authenticateBearerUserAal1();
    const company = requireRequestCompany();
    const db = companyClient(company.id);

    const { data: profile, error: profileError } = await db
      .from("profiles")
      .select("id")
      .eq("id", userId)
      .eq("company_id", company.id)
      .eq("is_active", true)
      .maybeSingle();

    if (profileError) {
      throw new Error(profileError.message);
    }
    if (!profile) {
      return { ok: false as const, reason: "invalid" as const };
    }

    if (rateLimitPublicForm("mfa-recovery", userId)) {
      try {
        await writeCompanyRecoveryAudit(db, {
          action: "mfa_recovery_codes.failed",
          userId,
          count: 1,
          result: "failure",
          errorCode: "RATE_LIMITED",
          reason: "rate_limited",
        });
      } catch (auditErr) {
        console.error(
          "Failed to write MFA recovery rate-limited audit:",
          auditErr instanceof Error ? auditErr.message : String(auditErr),
        );
      }
      return { ok: false as const, reason: "rate_limited" as const };
    }

    const normalised = normaliseRecoveryCode(data.code);
    if (!normalised) {
      await writeCompanyRecoveryAudit(db, {
        action: "mfa_recovery_codes.failed",
        userId,
        count: 1,
        result: "failure",
        errorCode: "INVALID_RECOVERY_CODE",
      });
      return { ok: false as const, reason: "invalid" as const };
    }

    const codeHash = hashRecoveryCode(normalised, readRecoveryPepper());
    const table = companyRecoveryCodesTable(db);

    const { data: consumed, error: consumeError } = await table
      .update({ used_at: new Date().toISOString() })
      .eq("company_id", company.id)
      .eq("user_id", userId)
      .eq("code_hash", codeHash)
      .is("used_at", null)
      .select("id")
      .maybeSingle();

    if (consumeError) {
      throw new Error(consumeError.message);
    }

    if (!consumed) {
      await writeCompanyRecoveryAudit(db, {
        action: "mfa_recovery_codes.failed",
        userId,
        count: 1,
        result: "failure",
        errorCode: "INVALID_RECOVERY_CODE",
      });
      return { ok: false as const, reason: "invalid" as const };
    }

    try {
      await deleteAllAuthFactors(userId);
    } catch (error) {
      try {
        const { error: restoreError } = await table.update({ used_at: null }).eq("id", consumed.id);
        if (restoreError) {
          console.error(
            "Failed to restore MFA recovery code after factor deletion failure:",
            restoreError.message,
          );
        }
      } catch (restoreErr) {
        console.error(
          "Failed to restore MFA recovery code after factor deletion failure:",
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
        );
      }
      throw error;
    }

    try {
      const { error: cleanupError } = await table
        .delete()
        .eq("company_id", company.id)
        .eq("user_id", userId);
      if (cleanupError) {
        console.error(
          "Failed to delete remaining MFA recovery codes after factor removal:",
          cleanupError.message,
        );
      }
    } catch (cleanupErr) {
      console.error(
        "Failed to delete remaining MFA recovery codes after factor removal:",
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      );
    }

    try {
      await writeCompanyRecoveryAudit(db, {
        action: "mfa_recovery_codes.used",
        userId,
        count: 1,
        result: "success",
      });
    } catch (auditErr) {
      console.error(
        "Failed to write MFA recovery used audit:",
        auditErr instanceof Error ? auditErr.message : String(auditErr),
      );
    }

    return { ok: true as const };
  });
