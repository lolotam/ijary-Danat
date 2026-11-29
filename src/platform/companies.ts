import { z } from "zod";

import { companySubdomainHost } from "@/company/hostCompany.server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { CompanyStatus, Database } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import { writePlatformAudit } from "@/platform/audit";
import { deleteAuthUser } from "@/platform/authAdmin.server";
import { COMPANY_NOT_FOUND, createPlatformStaffAccount } from "@/platform/companyStaffAccount";
import { COMPANY_UPDATE_CONFLICT } from "@/platform/companyUpdateConflict";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";
import { assertSlugAvailable, assertValidCompanySlug, SLUG_IMMUTABLE } from "@/platform/slug";

/**
 * عمليات سوبر الأدمن على الشركات: إنشاء شركة بمديرها الأول، وقراءتها،
 * وتعديل بياناتها. سرد الشركات في `companyList.ts`، والأرشفة والحذف في
 * `companyLifecycle.ts`.
 *
 * No role holds a delete grant on the table: the only deletion path is the
 * platform-only `platform_delete_empty_company` function, for an empty
 * suspended company (migration 346). A creation that fails halfway therefore
 * leaves a suspended company behind, not a deleted one.
 */

/** سبب الإيقاف الذي تحمله شركة فشل إنشاؤها. */
const CREATION_FAILED_REASON = "creation failed";

/** صف الشركة كما تعرضه لوحة المنصة. */
export type PlatformCompanyRow = {
  id: string;
  slug: string;
  nameAr: string;
  nameEn: string;
  status: CompanyStatus;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  addressAr: string | null;
  addressEn: string | null;
  createdAt: string;
  /** نسخة الصف: يغيّرها المشغّل `set_updated_at` مع كل تحديث، ويحملها الحفظ ليرفض كتابة أقدم. */
  updatedAt: string;
};

/** صف الشركة الخام كما يقرأ من قاعدة البيانات. */
export type CompanyRowRecord = {
  id: string;
  slug: string;
  name_ar: string;
  name_en: string;
  status: CompanyStatus;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  address_ar: string | null;
  address_en: string | null;
  created_at: string;
  updated_at: string;
};

/** رمز رفض تعديل اسم شركة أو رابطها بعد بدء حذفها، كما ترفعه قاعدة البيانات. */
const COMPANY_DELETION_IN_PROGRESS = "COMPANY_DELETION_IN_PROGRESS";

/** أعمدة الشركة التي تقرأها اللوحة وتكتبها عمليات التحديث. */
export const COMPANY_COLUMNS =
  "id, slug, name_ar, name_en, status, email, phone, whatsapp, address_ar, address_en, created_at, updated_at";

/** يحوّل صف الشركة الخام إلى الشكل الذي تعرضه اللوحة. */
export function toCompanyRow(row: CompanyRowRecord): PlatformCompanyRow {
  return {
    id: row.id,
    slug: row.slug,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    status: row.status,
    email: row.email,
    phone: row.phone,
    whatsapp: row.whatsapp,
    addressAr: row.address_ar,
    addressEn: row.address_en,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * يبني حمولة سطر التدقيق من صف الشركة.
 *
 * The audit log records what changed in the database's own words — the column
 * names — so a row can be read without the screen that wrote it.
 */
function companyAuditSnapshot(row: CompanyRowRecord): {
  name_ar: string;
  name_en: string;
  status: CompanyStatus;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  address_ar: string | null;
  address_en: string | null;
} {
  return {
    name_ar: row.name_ar,
    name_en: row.name_en,
    status: row.status,
    email: row.email,
    phone: row.phone,
    whatsapp: row.whatsapp,
    address_ar: row.address_ar,
    address_en: row.address_en,
  };
}

/**
 * يكتب صف الشركة ويعيد معرّفها.
 */
async function insertCompanyRow(nameAr: string, nameEn: string, slug: string): Promise<string> {
  const inserted = await supabaseAdmin
    .from("companies")
    .insert({ name_ar: nameAr, name_en: nameEn, slug })
    .select("id")
    .single();

  if (inserted.error || !inserted.data) {
    throw new Error(
      `company insert failed: ${inserted.error?.message ?? "the insert returned no row"}`,
    );
  }
  return inserted.data.id;
}

/**
 * يسجل نطاق الشركة الفرعي.
 *
 * The subdomain row is created with the company and is always verified — the
 * database refuses a subdomain row that is not.
 */
async function createSubdomainRow(companyId: string, host: string): Promise<void> {
  const domain = await supabaseAdmin.from("company_domains").insert({
    company_id: companyId,
    host,
    kind: "subdomain",
    is_primary: true,
    verification_status: "verified",
  });

  if (domain.error) {
    throw new Error(`company_domains insert failed: ${domain.error.message}`);
  }
}

/**
 * يهبّئ الشركة بالأدوار والقوالب والقوائم وسير العمل والأقسام والحدود.
 *
 * The copies come from the platform's own catalogue (`platform.default_rows`),
 * so no company begins with an empty panel or with another company's rows.
 */
async function seedCompanyDefaults(companyId: string): Promise<void> {
  const seeded = await supabaseAdmin.rpc("seed_company_defaults", { _company_id: companyId });

  if (seeded.error) {
    throw new Error(`seed_company_defaults failed: ${seeded.error.message}`);
  }
}

/**
 * يوقف الشركة التي فشل إنشاؤها ويمحو حساب المدير الأول، ثم يبلّغ عن الفشل.
 *
 * The company row stays: there is no delete grant on `companies`, and a row
 * left active would be a company with no administrator and a live address.
 * Suspending it takes it out of reach, and the reason on the row says why.
 *
 * Every problem met here is reported, never swallowed: the caller gets the
 * original failure and everything that could not be undone.
 */
async function unwindFailedCreation(
  companyId: string,
  actorId: string,
  slug: string,
  userId: string | null,
  cause: unknown,
): Promise<never> {
  const problems: string[] = [];

  if (userId) {
    const deleted = await deleteAuthUser(userId);
    if (deleted.error) {
      problems.push(`the administrator account could not be deleted: ${deleted.error.message}`);
    }
  }

  const suspended = await supabaseAdmin
    .from("companies")
    .update({
      status: "suspended",
      suspended_at: new Date().toISOString(),
      suspended_reason: CREATION_FAILED_REASON,
      suspended_by: actorId,
    })
    .eq("id", companyId);

  if (suspended.error) {
    problems.push(`the company could not be suspended: ${suspended.error.message}`);
  }

  try {
    await writePlatformAudit({
      action: "company.create_failed",
      entity: "company",
      entityId: companyId,
      companyId,
      actorId,
      before: null,
      after: { slug, status: "suspended", reason: CREATION_FAILED_REASON },
    });
  } catch (auditError) {
    problems.push(
      `the platform audit row could not be written: ${auditError instanceof Error ? auditError.message : String(auditError)}`,
    );
  }

  const causeMessage = cause instanceof Error ? cause.message : String(cause);
  throw new Error(
    problems.length > 0
      ? `company creation failed: ${causeMessage} (${problems.join("; ")})`
      : `company creation failed: ${causeMessage}`,
  );
}

export const createCompanySchema = z.object({
  nameAr: z.string().trim().min(1).max(120),
  nameEn: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(64),
  firstAdmin: z.object({
    fullName: z.string().trim().min(1).max(120),
    username: z
      .string()
      .trim()
      .min(3)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional()
      .nullable(),
    email: z.string().trim().email().max(320).optional().nullable(),
    phone: z.string().trim().max(32).optional().nullable(),
  }),
});

/** الحمولة التي يسجّلها سجل تدقيق المنصة عند إنشاء شركة. */
function companyCreationAuditPayload(
  creation: z.infer<typeof createCompanySchema>,
  host: string,
): Record<string, string | null> {
  return {
    name_ar: creation.nameAr,
    name_en: creation.nameEn,
    slug: creation.slug,
    host,
    first_admin: creation.firstAdmin.username ?? creation.firstAdmin.email ?? null,
  };
}

/**
 * ينشئ شركة بمديرها الأول، ويعيد معرّفها ونطاقها وكلمة المرور المؤقتة.
 *
 * The temporary password is returned once and never written anywhere: not to
 * a row, not to the audit payload, not to a log line. The account is flagged
 * `must_change_password`, so the password is spent at the first sign-in.
 */
export async function platformCreateCompany(input: {
  nameAr: string;
  nameEn: string;
  slug: string;
  firstAdmin: {
    fullName: string;
    username?: string | null;
    email?: string | null;
    phone?: string | null;
  };
}): Promise<{ companyId: string; host: string; tempPassword: string }> {
  const admin = await requirePlatformAdmin();
  const creation = parseServerInput(createCompanySchema, input);

  assertValidCompanySlug(creation.slug);
  await assertSlugAvailable(creation.slug);

  const host = companySubdomainHost(creation.slug);
  const companyId = await insertCompanyRow(creation.nameAr, creation.nameEn, creation.slug);

  let adminUserId: string | null = null;
  try {
    await createSubdomainRow(companyId, host);
    await seedCompanyDefaults(companyId);

    const account = await createPlatformStaffAccount({
      grantedBy: admin.userId,
      companyId,
      fullName: creation.firstAdmin.fullName,
      username: creation.firstAdmin.username,
      email: creation.firstAdmin.email,
      phone: creation.firstAdmin.phone,
      role: "admin",
    });
    adminUserId = account.userId;

    await writePlatformAudit({
      action: "company.create",
      entity: "company",
      entityId: companyId,
      companyId,
      actorId: admin.userId,
      before: null,
      after: companyCreationAuditPayload(creation, host),
    });

    return { companyId, host, tempPassword: account.tempPassword };
  } catch (cause) {
    return unwindFailedCreation(companyId, admin.userId, creation.slug, adminUserId, cause);
  }
}

export const updateCompanySchema = z.object({
  companyId: z.string().uuid(),
  nameAr: z.string().trim().min(1).max(120).optional(),
  nameEn: z.string().trim().min(1).max(120).optional(),
  email: z.string().trim().email().max(320).optional().nullable(),
  phone: z.string().trim().max(32).optional().nullable(),
  whatsapp: z.string().trim().max(32).optional().nullable(),
  addressAr: z.string().trim().max(240).optional().nullable(),
  addressEn: z.string().trim().max(240).optional().nullable(),
  slug: z.string().optional(),
  /** `updatedAt` of the row the form was loaded from, passed back as read. */
  expectedUpdatedAt: z.string().min(1).max(64),
});

/**
 * يبني ما يتغيّر في صف الشركة من طلب التحديث.
 *
 * A field the request did not mention stays out of the patch, so a partial
 * update never blanks the fields it says nothing about.
 */
function companyPatchFromInput(
  update: z.infer<typeof updateCompanySchema>,
): Database["public"]["Tables"]["companies"]["Update"] {
  const patch: Database["public"]["Tables"]["companies"]["Update"] = {};
  if (update.nameAr !== undefined) patch.name_ar = update.nameAr;
  if (update.nameEn !== undefined) patch.name_en = update.nameEn;
  if (update.email !== undefined) patch.email = update.email;
  if (update.phone !== undefined) patch.phone = update.phone;
  if (update.whatsapp !== undefined) patch.whatsapp = update.whatsapp;
  if (update.addressAr !== undefined) patch.address_ar = update.addressAr;
  if (update.addressEn !== undefined) patch.address_en = update.addressEn;
  return patch;
}

/**
 * يحدّث اسم الشركة وبيانات الاتصال بها.
 *
 * The short name is not editable: the database freezes `companies.slug` after
 * the insert (migration 254), because the company's address is built on it.
 * A request that carries one is refused rather than ignored, so the panel
 * never reports a change that did not happen. While a deletion is in
 * progress the database refuses a rename (migration 346), and the refusal
 * becomes `COMPANY_DELETION_IN_PROGRESS`.
 *
 * The update applies only while `updated_at` still equals the version the
 * form was loaded from (`set_updated_at` moves it on every update), so two
 * saves built on the same version cannot both land: whichever reaches the
 * row second, an older one included, changes nothing and is refused with
 * `COMPANY_UPDATE_CONFLICT`, and nothing is audited.
 */
export async function platformUpdateCompany(input: {
  companyId: string;
  nameAr?: string;
  nameEn?: string;
  email?: string | null;
  phone?: string | null;
  whatsapp?: string | null;
  addressAr?: string | null;
  addressEn?: string | null;
  slug?: string;
  expectedUpdatedAt: string;
}): Promise<PlatformCompanyRow> {
  const admin = await requirePlatformAdmin();
  const update = parseServerInput(updateCompanySchema, input);

  if (update.slug !== undefined) {
    throw new Error(SLUG_IMMUTABLE);
  }

  const { data: company, error: lookupError } = await supabaseAdmin
    .from("companies")
    .select(COMPANY_COLUMNS)
    .eq("id", update.companyId)
    .maybeSingle();

  if (lookupError) {
    throw new Error(`company lookup failed: ${lookupError.message}`);
  }
  if (!company) {
    throw new Error(COMPANY_NOT_FOUND);
  }

  const patch = companyPatchFromInput(update);
  if (Object.keys(patch).length === 0) {
    // Nothing changed, so nothing is audited: an audit row would claim a
    // mutation that never happened.
    return toCompanyRow(company);
  }

  const updated = await supabaseAdmin
    .from("companies")
    .update(patch)
    .eq("id", update.companyId)
    .eq("updated_at", update.expectedUpdatedAt)
    .select(COMPANY_COLUMNS)
    .maybeSingle();

  if (updated.error?.message.includes(COMPANY_DELETION_IN_PROGRESS)) {
    throw new Error(COMPANY_DELETION_IN_PROGRESS);
  }
  if (updated.error) {
    throw new Error(`company update failed: ${updated.error.message}`);
  }
  if (!updated.data) {
    throw new Error(COMPANY_UPDATE_CONFLICT);
  }

  await writePlatformAudit({
    action: "company.update",
    entity: "company",
    entityId: update.companyId,
    companyId: update.companyId,
    actorId: admin.userId,
    before: companyAuditSnapshot(company),
    after: companyAuditSnapshot(updated.data),
  });

  return toCompanyRow(updated.data);
}

const getCompanySchema = z.object({ companyId: z.string().uuid() });

/** صف الشركة مع أعمدة الإيقاف والأرشفة، كما تعرضه صفحة تفاصيل الشركة. */
export type PlatformCompanyDetail = PlatformCompanyRow & {
  suspendedAt: string | null;
  suspendedReason: string | null;
  suspendedBy: string | null;
  archivedAt: string | null;
  archivedBy: string | null;
  /** وقت بدء حذف لم يكتمل؛ `null` حين لم يبدأ حذف (migration 346). */
  deletionStartedAt: string | null;
};

/**
 * يقرأ شركة واحدة بمعرّفها مع سبب إيقافها ووقت أرشفتها.
 *
 * The list view does not carry the suspension columns, but the detail screen
 * must show why a company was stopped — that reason is the only record of the
 * decision, and it lives on the row. The archive columns decide whether the
 * screen offers "archive" or "restore".
 */
export async function platformGetCompany(input: {
  companyId: string;
}): Promise<PlatformCompanyDetail> {
  await requirePlatformAdmin();
  const lookup = parseServerInput(getCompanySchema, input);

  const { data: company, error } = await supabaseAdmin
    .from("companies")
    .select(
      `${COMPANY_COLUMNS}, suspended_at, suspended_reason, suspended_by, archived_at, archived_by, deletion_started_at`,
    )
    .eq("id", lookup.companyId)
    .maybeSingle();

  if (error) {
    throw new Error(`company lookup failed: ${error.message}`);
  }
  if (!company) {
    throw new Error(COMPANY_NOT_FOUND);
  }

  return {
    ...toCompanyRow(company),
    suspendedAt: company.suspended_at,
    suspendedReason: company.suspended_reason,
    suspendedBy: company.suspended_by,
    archivedAt: company.archived_at,
    archivedBy: company.archived_by,
    deletionStartedAt: company.deletion_started_at,
  };
}
