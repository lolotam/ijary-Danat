import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { writePasswordUnderReservation } from "@/auth/passwordWrite.server";
import { RESET_CLEANUP_FAILED } from "@/auth/passwordWriteCodes";
import { companyClient } from "@/company/companyClient.server";
import { requireRequestCompany } from "@/company/requestCompany.server";
import { assertNotSupportSession } from "@/company/supportSessionGuard";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { authErrorMessage } from "@/lib/authErrorMessage";
import { COMPANY_OWNER_PROTECTED } from "@/lib/companyOwnerProtection";
import { parseServerInput } from "@/lib/parseServerInput";
import { normalisePhoneForSave } from "@/lib/phoneConflicts.server";
import { signOutAuthUser, updateAuthUserById } from "@/platform/authAdmin.server";
import type { AppRole, TablesUpdate } from "@/integrations/supabase/database.types";
import { syncTenantContact } from "@/fns/syncTenantContact";
import { isTenantAccountConflict, TENANT_ALREADY_HAS_ACCOUNT } from "@/lib/tenantPortalAccount";
import { requireRole } from "@/fns/requirePermission";
import {
  companyPasswordWriteStore,
  reserveCompanyPasswordWrite,
} from "@/fns/passwordWriteStore.server";
import {
  assertUsernameAvailable,
  emailTakenError,
  isEmailConflict,
  isEmailTaken,
  isUsernameConflict,
  usernameTakenError,
} from "@/lib/userConflicts.server";

/**
 * يحدّث بيانات حساب قائم (للمدير فقط).
 *
 * Update an existing user's account details (admin only).
 * Password changes go through the platform's GoTrue admin helper, which also
 * keeps the login keyed on the account's synthetic auth email (research.md
 * R3); the real address is written to the profile row only, unique per company.
 */

const schema = z.object({
  userId: z.string().uuid(),
  username: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "Username must be alphanumeric")
    .optional(),
  displayName: z.string().trim().min(1).max(120).optional(),
  email: z.string().email().optional().nullable(),
  phone: z.string().trim().max(32).optional().nullable(),
  password: z.string().min(8).max(128).optional(),
  /** The user's managerial role. Swapped, never merged — see the handler. */
  role: z.enum(["admin", "accountant", "collector", "readonly"]).optional().nullable(),
  /** Portal link for a tenant account (`profiles.tenant_id`). */
  tenantId: z.string().uuid().optional().nullable(),
  /** Managerial multi-tenant switcher rows (`user_tenants`). */
  tenantIds: z.array(z.string().uuid()).optional(),
});

/** شكل خطأ GoTrue كما يعيده المساعد الإداري. */
type AuthUpdateError = NonNullable<Awaited<ReturnType<typeof updateAuthUserById>>["error"]>;

/**
 * يحوّل خطأ GoTrue عند تحديث الحساب إلى الخطأ المفهوم للشاشة (بريد مأخوذ أو رسالة GoTrue).
 */
async function throwAuthUpdateError(
  error: AuthUpdateError,
  realEmail: string | null,
): Promise<never> {
  if (realEmail && isEmailTaken(error)) throw await emailTakenError(realEmail);
  throw new Error(authErrorMessage(error, "Failed to update the auth user"));
}

/**
 * يكتب تحديث الحساب الذي يحمل كلمة مرور تحت حجز الكتابة (D7): يحجز أولاً، ثم يستدعي
 * GoTrue مرة واحدة، ثم يُنهي (إبطال الروابط والرموز المفتوحة وتحرير الحجز).
 *
 * The email, metadata and password stay one GoTrue call, as before. A write
 * already in flight for the account (or a reservation lost before the
 * permit) fails the save with `PASSWORD_WRITE_BUSY` before anything changes;
 * an ambiguous outcome holds the account and fails the save with a fixed
 * code. A definitive refusal always fails the save. Returns whether the
 * finalize failed, so the caller audits `cleanup_failed` and warns.
 */
async function writeAuthWithPassword(
  db: ReturnType<typeof companyClient>,
  userId: string,
  authUpdates: Parameters<typeof updateAuthUserById>[1],
  realEmail: string | null,
): Promise<{ cleanupFailed: boolean }> {
  // A busy reservation throws `PasswordWriteBusyError`, whose message is the
  // fixed `PASSWORD_WRITE_BUSY` code the screens map.
  const attempt = await reserveCompanyPasswordWrite(db, userId);
  const captured: { error: AuthUpdateError | null } = { error: null };
  const written = await writePasswordUnderReservation(
    companyPasswordWriteStore(db, attempt),
    async () => {
      const result = await updateAuthUserById(userId, authUpdates);
      captured.error = result.error;
      return result;
    },
    { scope: "user-update", signOutOnAmbiguous: () => signOutAuthUser(userId) },
  );
  if (written.kind === "ambiguous") throw new Error("PASSWORD_UPDATE_AMBIGUOUS");
  if (written.kind === "rejected") {
    if (captured.error) await throwAuthUpdateError(captured.error, realEmail);
    throw new Error("Failed to update the auth user");
  }
  if (written.revokeFailed) console.error(`[user-update] ${RESET_CLEANUP_FAILED}`);
  return { cleanupFailed: written.revokeFailed };
}

/** يطبّع البريد الإلكتروني للمقارنة بين القيمة المرسلة والمخزّنة. */
function normalizeEmail(value: string | null | undefined): string | null {
  return value?.trim().toLowerCase() || null;
}

/** يطبّع رقم الهاتف للمقارنة بين القيمة المرسلة والمخزّنة. */
function normalizePhone(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

/**
 * يتحقق مما إذا كان الطلب يحاول تغيير أي من بيانات دخول المستخدم (كلمة المرور أو
 * اسم المستخدم أو البريد أو الجوال) مقارنةً بالقيم المخزّنة حاليًا.
 */
function ownerCredentialChangeRequested(
  data: {
    password?: string;
    username?: string;
    email?: string | null;
    phone?: string | null;
  },
  current: {
    username: string | null;
    email: string | null;
    phone: string | null;
  },
): boolean {
  if (data.password !== undefined) return true;
  if (data.username !== undefined && data.username !== current.username) return true;
  if (data.email !== undefined && normalizeEmail(data.email) !== normalizeEmail(current.email)) {
    return true;
  }
  if (data.phone !== undefined && normalizePhone(data.phone) !== normalizePhone(current.phone)) {
    return true;
  }
  return false;
}

/**
 * يزيل حقول الدخول غير المتغيّرة (اسم المستخدم والبريد والجوال) عند تعديل غير
 * المالك لملف المالك الأساسي، حتى لا يعيد حفظ النموذج كتابتها في GoTrue أو الملف الشخصي.
 */
function stripUnchangedOwnerCredentials<
  T extends {
    username?: string;
    email?: string | null;
    phone?: string | null;
  },
>(
  data: T,
  current: {
    username: string | null;
    email: string | null;
    phone: string | null;
  },
): T {
  const next = { ...data };
  if (next.username !== undefined && next.username === current.username) {
    delete next.username;
  }
  if (next.email !== undefined && normalizeEmail(next.email) === normalizeEmail(current.email)) {
    delete next.email;
  }
  if (next.phone !== undefined && normalizePhone(next.phone) === normalizePhone(current.phone)) {
    delete next.phone;
  }
  return next;
}

export const updateAppUser = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseServerInput(schema, data))
  .handler(async ({ data, context }) => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    await requireRole(context, "admin", {
      attempted: "user.update",
      refusal: "Only an admin may update a user account.",
    });

    const company = requireRequestCompany();
    const db = companyClient(company.id);

    // The profile's current tenant link is read once, before any durable
    // write: it decides both which tenant the phone-conflict check excludes
    // and which tenant the contact sync targets when this request does not
    // move the link itself. Skipped when neither needs it.
    let updateData = data;
    let currentTenantId: string | null = null;
    const needsRoleChangeCheck = data.role != null && data.role !== "admin";
    const hasCredentialField =
      data.password !== undefined ||
      data.username !== undefined ||
      data.email !== undefined ||
      data.phone !== undefined;
    if (data.tenantId === undefined || needsRoleChangeCheck || hasCredentialField) {
      const currentProfile = await db
        .from("profiles")
        .select("tenant_id, is_company_owner, username, email, phone")
        .eq("id", data.userId)
        .single();
      if (currentProfile.error) throw new Error(currentProfile.error.message);
      if (currentProfile.data.is_company_owner) {
        if (needsRoleChangeCheck) {
          throw new Error(COMPANY_OWNER_PROTECTED);
        }
        if (context.userId !== data.userId) {
          if (ownerCredentialChangeRequested(data, currentProfile.data)) {
            throw new Error(COMPANY_OWNER_PROTECTED);
          }
          updateData = stripUnchangedOwnerCredentials(data, currentProfile.data);
        }
      }
      currentTenantId = currentProfile.data.tenant_id;
    }

    // `undefined` means "the form did not send this field"; an empty string
    // means "the admin cleared it". Only the second should null the column.
    //
    // The conflict check must run against the tenant this save is landing on,
    // not necessarily the one already stored: an admin can change tenantId
    // and phone in the same request, and checking against the stale
    // tenant_id could wrongly refuse — or wrongly allow — the save. So the
    // incoming tenantId wins whenever it was actually sent (`!== undefined`
    // — `null` is a meaningful "cleared the link" value here, not "absent"),
    // and only falls back to the profile's current tenant_id when tenantId
    // was not part of this request at all.
    let phone: string | null | undefined;
    if (updateData.phone !== undefined) {
      const excludeTenantId =
        updateData.tenantId !== undefined ? updateData.tenantId : currentTenantId;
      phone = await normalisePhoneForSave(updateData.phone, updateData.userId, excludeTenantId);
    }

    /*
     * The real address belongs in `profiles` only. The login itself is keyed on
     * the account's synthetic auth email (research.md R3), which the auth
     * helper below derives from the user id — a sent email only signals that
     * the account's address changed, and is what the helper replaces.
     */
    const realEmail =
      updateData.email && updateData.email.length ? updateData.email.toLowerCase() : null;

    // Before any auth write: a re-link refused by migration 224 after the email
    // or password had already changed would fail the save yet keep the new
    // credentials. The unique index still catches a concurrent re-link.
    if (updateData.tenantId) {
      const linked = await db
        .from("profiles")
        .select("id")
        .eq("tenant_id", updateData.tenantId)
        .neq("id", updateData.userId)
        .limit(1);
      if (linked.error) throw new Error(linked.error.message);
      if (linked.data?.length) throw new Error(TENANT_ALREADY_HAS_ACCOUNT);
    }

    // Same reason: a taken username used to be refused by the profile write
    // below, after the login's email and password had already been changed.
    if (updateData.username) await assertUsernameAvailable(updateData.username, updateData.userId);

    const authUpdates: { email?: string; password?: string; user_metadata?: object } = {};
    // The real address goes in here only as the change signal; the helper
    // converts it into the account's synthetic address before GoTrue sees it,
    // so no admin edit can leave a real deliverable address as a login.
    if (realEmail) authUpdates.email = realEmail;
    if (updateData.password) authUpdates.password = updateData.password;
    if (updateData.username || updateData.displayName) {
      authUpdates.user_metadata = {
        ...(updateData.username ? { username: updateData.username } : {}),
        ...(updateData.displayName ? { display_name: updateData.displayName } : {}),
      };
    }
    let cleanupFailed = false;
    if (updateData.password) {
      ({ cleanupFailed } = await writeAuthWithPassword(
        db,
        updateData.userId,
        authUpdates,
        realEmail,
      ));
    } else if (Object.keys(authUpdates).length) {
      const authRes = await updateAuthUserById(updateData.userId, authUpdates);
      if (authRes.error) await throwAuthUpdateError(authRes.error, realEmail);
    }

    const profileUpdates: TablesUpdate<"profiles"> = {};
    if (updateData.username) profileUpdates.username = updateData.username;
    if (updateData.displayName) profileUpdates.display_name = updateData.displayName;
    if (realEmail) profileUpdates.email = realEmail;
    if (phone !== undefined) profileUpdates.phone = phone;
    // `undefined` means the form did not send the field; `null` means the admin
    // cleared the portal link, and only the second should write.
    if (updateData.tenantId !== undefined) profileUpdates.tenant_id = updateData.tenantId;
    if (Object.keys(profileUpdates).length) {
      const profileRes = await db
        .from("profiles")
        .update(profileUpdates)
        .eq("id", updateData.userId);
      if (profileRes.error) {
        if (isUsernameConflict(profileRes.error)) {
          throw usernameTakenError(updateData.username!);
        }
        // A duplicate real address inside the company is refused by
        // `profiles_company_email_lower_idx`; explained rather than raw.
        if (realEmail && isEmailConflict(profileRes.error)) {
          throw await emailTakenError(realEmail);
        }
        // Re-linking to a tenant that already has an account hits migration 224.
        throw new Error(
          isTenantAccountConflict(profileRes.error)
            ? TENANT_ALREADY_HAS_ACCOUNT
            : profileRes.error.message,
        );
      }
    }

    // Relinking a tenant portal account to a (possibly different) tenant must
    // enable that tenant's portal, exactly as createAppUser does at account
    // creation — otherwise the portal refuses the user with "Tenant portal
    // disabled" and nothing on this screen explains why. Best-effort, same as
    // createAppUser: this must not fail the whole save, and the previously
    // linked tenant's portal is left alone — other accounts may still use it.
    if (data.tenantId) {
      await db.from("tenants").update({ tenant_portal_enabled: true }).eq("id", data.tenantId);
    }

    /*
     * Role changes swap the *managerial* role only.
     *
     * A user can hold several roles at once — an accountant who also holds
     * `tenant` is a real shape in this database. Treating the form's single
     * select as the whole truth would delete the tenant role on every save, and
     * with it the portal access that role represents. So the swap is scoped to
     * the managerial roles and `tenant` is left to the grant/revoke controls,
     * which are the only things that should ever touch it.
     */
    if (data.role) {
      const existing = await db.from("user_roles").select("role").eq("user_id", data.userId);
      if (existing.error) throw new Error(existing.error.message);

      const managerial = (existing.data ?? [])
        .map((row) => row.role)
        .filter((role): role is Exclude<AppRole, "tenant"> => role !== "tenant");

      if (!managerial.includes(data.role)) {
        if (managerial.length) {
          const dropped = await db
            .from("user_roles")
            .delete()
            .eq("user_id", data.userId)
            .in("role", managerial);
          if (dropped.error) throw new Error(dropped.error.message);
        }
        const granted = await db.from("user_roles").insert({
          company_id: company.id,
          user_id: data.userId,
          role: data.role,
          granted_by: context.userId,
        });
        if (granted.error) throw new Error(granted.error.message);
      }
    }

    // Replace rather than diff: the lists are small and a full replace lands on
    // the same result whatever the previous state was.
    if (data.tenantIds !== undefined) {
      const cleared = await db
        .from("user_tenants" as any)
        .delete()
        .eq("user_id", data.userId);
      if (cleared.error) throw new Error(cleared.error.message);

      if (data.tenantIds.length) {
        const linked = await db.from("user_tenants" as any).insert(
          data.tenantIds.map((tenantId) => ({
            company_id: company.id,
            user_id: data.userId,
            tenant_id: tenantId,
            created_by: context.userId,
          })) as any,
        );
        if (linked.error) throw new Error(linked.error.message);
      }
    }

    await db.rpc("write_audit", {
      p_action: "user.update",
      p_entity_type: "user",
      p_entity_id: data.userId,
      p_before: null,
      p_after: {
        username: updateData.username ?? null,
        display_name: updateData.displayName ?? null,
        email: realEmail ?? null,
        phone: phone ?? null,
        password_changed: Boolean(updateData.password),
        ...(cleanupFailed ? { cleanup_failed: true } : {}),
        role: updateData.role ?? null,
        tenant_id: updateData.tenantId ?? null,
        tenant_ids: updateData.tenantIds ?? null,
      },
      p_result: "success",
      p_error_code: null,
    });

    // Mirror the account's contact details onto the tenant record. The target
    // is the *effective post-update* tenant — the payload's tenantId when the
    // request moved the portal link, else the profile's current one — and the
    // sync is skipped entirely when that is null (no tenant to sync to). Like
    // the portal flag above, this runs after the save has landed, so a failure
    // is returned as `tenantContactSynced: false` for the UI to warn about
    // rather than failing a call whose writes all succeeded.
    const effectiveTenantId =
      updateData.tenantId !== undefined ? updateData.tenantId : currentTenantId;
    let tenantContactSynced = true;
    if (effectiveTenantId) {
      const contactSync = await syncTenantContact(effectiveTenantId, {
        email: updateData.email ? updateData.email.toLowerCase() : undefined,
        phone: phone ?? undefined,
      });
      if (!contactSync.synced) {
        console.error("Tenant contact sync failed", contactSync.error);
        tenantContactSynced = false;
      }
    }

    return {
      updated: true as const,
      userId: data.userId,
      tenantContactSynced,
      ...(cleanupFailed ? { warning: RESET_CLEANUP_FAILED } : {}),
    };
  });
