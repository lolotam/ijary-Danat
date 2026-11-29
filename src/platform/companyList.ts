import { z } from "zod";

import { normalizePostgrestSearch } from "@/hooks/querySearch";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { CompanyStatus } from "@/integrations/supabase/database.types";
import { parseServerInput } from "@/lib/parseServerInput";
import { COMPANY_COLUMNS, toCompanyRow, type PlatformCompanyRow } from "@/platform/companies";
import { requirePlatformAdmin } from "@/platform/requirePlatformAdmin.server";

/**
 * سرد شركات المنصة للوحة سوبر الأدمن: بحث، وتصفية بالحالة، وفصل المؤرشفة.
 *
 * Split out of `companies.ts`, which had grown past the file-size ceiling; the
 * list is read-only and changes for its own reasons (filters, columns).
 */

/** الحد الأقصى لعدد الشركات في صفحة واحدة. */
const MAX_PAGE_SIZE = 200;

/** حجم الصفحة الافتراضي. */
const DEFAULT_PAGE_SIZE = 50;

/** صف الشركة في قائمة الشركات، بعدد حساباتها ووقت أرشفتها. */
export type PlatformCompanySummary = PlatformCompanyRow & {
  userCount: number;
  archivedAt: string | null;
};

export const listCompaniesSchema = z.object({
  status: z.enum(["active", "suspended"]).optional(),
  search: z.string().trim().max(120).optional(),
  archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  offset: z.number().int().min(0).optional(),
});

/**
 * يسرد شركات المنصة مع حالتها وعدد حسابات كل منها.
 *
 * Archived companies and live ones are two separate lists: the default list
 * hides every row with `archived_at` set, and `archived: true` shows only
 * those. An archived company is one the owner has put away, so it must not
 * crowd the companies still being worked on.
 *
 * The account count comes from one query over the listed companies rather than
 * one count query per company: the panel shows a whole page of companies at
 * once, and a count per row would turn one page into dozens of round trips.
 */
export async function platformListCompanies(input: {
  status?: CompanyStatus;
  search?: string;
  archived?: boolean;
  limit?: number;
  offset?: number;
}): Promise<{ rows: PlatformCompanySummary[]; count: number }> {
  await requirePlatformAdmin();
  const listing = parseServerInput(listCompaniesSchema, input);

  let query = supabaseAdmin
    .from("companies")
    .select(`${COMPANY_COLUMNS}, archived_at`, { count: "exact" });

  query = listing.archived ? query.not("archived_at", "is", null) : query.is("archived_at", null);

  if (listing.status) {
    query = query.eq("status", listing.status);
  }

  if (listing.search) {
    const term = normalizePostgrestSearch(listing.search);
    if (term) {
      query = query.or(`name_ar.ilike.%${term}%,name_en.ilike.%${term}%,slug.ilike.%${term}%`);
    }
  }

  const {
    data: companies,
    error,
    count,
  } = await query
    .order("created_at", { ascending: false })
    .range(listing.offset ?? 0, (listing.offset ?? 0) + (listing.limit ?? DEFAULT_PAGE_SIZE) - 1);

  if (error) {
    throw new Error(`companies lookup failed: ${error.message}`);
  }

  const rows = companies ?? [];
  const userCounts = await countAccountsPerCompany(rows.map((row) => row.id));

  return {
    rows: rows.map((row) => ({
      ...toCompanyRow(row),
      userCount: userCounts.get(row.id) ?? 0,
      archivedAt: row.archived_at,
    })),
    count: count ?? rows.length,
  };
}

/**
 * يعدّ حسابات كل شركة في القائمة، بجملة واحدة.
 */
async function countAccountsPerCompany(companyIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (companyIds.length === 0) {
    return counts;
  }

  const { data: profiles, error } = await supabaseAdmin
    .from("profiles")
    .select("company_id")
    .in("company_id", companyIds);

  if (error) {
    throw new Error(`profiles count failed: ${error.message}`);
  }

  for (const profile of profiles ?? []) {
    if (!profile.company_id) continue;
    counts.set(profile.company_id, (counts.get(profile.company_id) ?? 0) + 1);
  }
  return counts;
}
