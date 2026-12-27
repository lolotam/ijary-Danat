/**
 * قائمة العقود وتصديرها: جلب مدى الصفوف ثم تعليق العلاقات عليها.
 *
 * Split out of `useContracts.ts`, which re-exports everything here — import
 * from `@/hooks/useContracts`, not this file, so test mocks of that path keep
 * intercepting.
 */
import { useQuery } from "@tanstack/react-query";

import { DEFAULT_ARCHIVE_MODE } from "@/hooks/archiveMode";
import {
  type Contract,
  type ContractListParams,
  type ContractWithRelations,
  concessionMonthsByContract,
} from "@/hooks/contractHelpers";
import { fetchContractListRelations } from "@/hooks/listRelations";
import { pageRange } from "@/hooks/pagination";
import type { ContractUnitDetail } from "@/hooks/useContractRelations";
import { normalizePostgrestSearch } from "@/hooks/querySearch";
import { supabase } from "@/integrations/supabase/client";
import { fetchExportRows } from "@/lib/pagedQuery";
import { executePagedRangeQuery } from "@/lib/pagedRangeRecovery";
import { markNonRetryableQueryError } from "@/lib/queryRetry";
import { endedStatesFilter } from "@/lib/contractLifecycle";
import { concessionColumnsByContract } from "@/lib/concessionColumns";

/** أعمدة الترشيح بوحدة العقد: ربط داخلي بصفوف contract_units كي يبقى العدّ والترقيم على الخادم. */
export const UNIT_FILTER_SELECT = "*, contract_units!inner(unit_id)";

/**
 * يزيل صفوف contract_units المضمّنة التي أُضيفت للترشيح فقط.
 *
 * `UNIT_FILTER_SELECT` nests a `contract_units` array on every row purely so
 * PostgREST can filter on it. Leaving it attached would hand consumers a unit
 * list filtered to one unit and therefore wrong for any other purpose — the
 * units a contract really covers come from `fetchContractListRelations`.
 */
export function stripEmbeddedContractUnits<T>(row: T): T {
  if (row && typeof row === "object" && "contract_units" in row) {
    const { contract_units: _filterOnly, ...rest } = row as T & { contract_units: unknown };
    return rest as T;
  }
  return row;
}

/**
 * يجلب مدى صفوف العقود المطابقة للمرشّحات — اللب المشترك بين القائمة والتصدير.
 *
 * Relations are attached by the caller, not here: the export attaches them once
 * across every page rather than once per page, so the chunked fan-out below
 * runs a single time no matter how many pages the export needed.
 *
 * `recoverRangeMiss` defaults to `true` for single-page list reads; the CSV
 * export passes `false` so a mid-export 416 rejects instead of stopping the
 * offset loop early on a torn partial snapshot.
 */
async function fetchContractRange(
  params: Omit<ContractListParams, "page" | "pageSize">,
  from: number,
  to: number,
  recoverRangeMiss = true,
): Promise<{ rows: Contract[]; count: number; recovered: boolean }> {
  const { search = "", state, tenantId, unitId, archiveMode = DEFAULT_ARCHIVE_MODE } = params;

  /**
   * يبني استعلام العقود بالمرشّحات والترتيب نفسها للقراءة النطاقية وعدّ الرؤوس.
   *
   * Both PostgREST reads must filter identically so the `PGRST103` recovery
   * count is honest about the same slice the page asked for.
   */
  const buildContractQuery = (head: boolean) => {
    let query = supabase
      .from("contracts")
      .select((unitId ? UNIT_FILTER_SELECT : "*") as "*", {
        count: "exact",
        ...(head ? { head: true } : {}),
      })
      // See the matching filter in useTenants: archiving stamps `archived_at`
      // on the tenant *and* their contract, and both must leave the normal
      // lists. Invoices, payments, allocations and receipts are untouched —
      // archived never means deleted.
      // `id` is the unique tiebreaker. `created_at` alone is not unique, and an
      // offset page boundary that falls between two rows sharing a timestamp can
      // return one of them twice and skip the other. A total order makes each
      // page boundary deterministic (Codex review, PR #218).
      .order("created_at", { ascending: false })
      .order("id", { ascending: true });
    if (!head) query = query.range(from, to);
    // A contract is archived when it was archived OR when its state says it
    // ended. `close_out_contract` stamps `archived_at` only for the `archive`
    // outcome (migration 114), so splitting on that column alone left every
    // contract closed out as terminated sitting in Current — still offering
    // a Close-out action for a contract that was already closed. Mirrors
    // `public.contract_is_ended`, which the tab badge counts through.
    if (archiveMode === "current") {
      query = query.is("archived_at", null).not("state", "in", endedStatesFilter());
    } else if (archiveMode === "archived") {
      query = query.or(`archived_at.not.is.null,state.in.${endedStatesFilter()}`);
    }
    if (state) query = query.eq("state", state);
    if (tenantId) query = query.eq("tenant_id", tenantId);
    if (unitId) query = query.eq("contract_units.unit_id", unitId);
    const term = normalizePostgrestSearch(search);
    if (term) query = query.ilike("code", `%${term}%`);
    return query;
  };

  const { rows, count, recovered } = await executePagedRangeQuery<Contract>({
    from,
    recoverRangeMiss,
    buildRangeQuery: () => buildContractQuery(false),
    buildHeadQuery: () => buildContractQuery(true),
  });
  // The embedded rows exist only to filter; every consumer downstream expects a
  // plain contract row and gets its relations attached above.
  return { rows: rows.map(stripEmbeddedContractUnits), count, recovered };
}

/**
 * يعلّق المستأجر والوحدات والعلامة والتنازلات والتأخّر على صفوف العقود.
 *
 * One request for every relation (`contract_list_relations`, migration 244)
 * instead of the six that used to run one after another. The ids travel in the
 * POST body, so the 414 that forced chunking a long `in()` filter cannot occur.
 */
async function attachContractRelations(contracts: Contract[]): Promise<ContractWithRelations[]> {
  if (!contracts.length) return [];

  const relations = await fetchContractListRelations(contracts.map((contract) => contract.id));
  const tenantById = new Map(relations.tenants.map((tenant) => [tenant.id, tenant]));
  const unitById = new Map(relations.units.map((unit) => [unit.id, unit]));
  const propertyById = new Map(relations.properties.map((property) => [property.id, property]));
  // Grouped in line_order (the RPC orders them), so `units[0]` is always the
  // contract's primary unit.
  const unitsByContract = new Map<string, ContractUnitDetail[]>();
  for (const row of relations.contractUnits) {
    const unit = unitById.get(row.unit_id);
    if (!unit) continue;
    const detail: ContractUnitDetail = {
      unit,
      property: propertyById.get(unit.property_id) ?? null,
      monthlyAmount: row.monthly_amount,
    };
    const forContract = unitsByContract.get(row.contract_id);
    if (forContract) forContract.push(detail);
    else unitsByContract.set(row.contract_id, [detail]);
  }
  // Active concessions only, mirroring the invoicing logic (migration 37).
  const monthsByContract = concessionMonthsByContract(relations.concessions);
  const columnsByContract = concessionColumnsByContract(relations.concessions);
  return contracts.map((contract) => {
    const columns = columnsByContract.get(contract.id);
    return {
      ...contract,
      tenant: tenantById.get(contract.tenant_id) ?? null,
      units: unitsByContract.get(contract.id) ?? [],
      brandLogoUrl: relations.brandByContract.get(contract.id)?.logoUrl ?? null,
      concessionMonths: monthsByContract.get(contract.id) ?? 0,
      freeMonths: columns?.freeMonths ?? 0,
      percentDiscount: columns?.percentDiscount ?? null,
      fixedDiscount: columns?.fixedDiscount ?? null,
      hasOverdue: relations.overdueContractIds.has(contract.id),
    };
  });
}

/**
 * يقرأ صفحة من العقود مع عدّ دقيق وترشيح خادمي اختياري (الوحدة عبر
 * `contract_units`، المستأجر، الحالة، البحث) ونمط أرشفة يحدد نطاق القائمة، ثم
 * يعلّق المستأجر والوحدات والعلامة والتنازلات على صفوفها.
 *
 * عقود الوحدة تُقرأ بترشيح `unitId` ونمط الأرشفة المختار، مستقلّةً عن استعلام
 * بطاقة العقد النشط الذي يطلب الحالة `active` بحجم صفحة 1.
 */
export function useContracts(params: ContractListParams = {}, enabled = true) {
  const {
    page = 1,
    pageSize = 10,
    search = "",
    state,
    tenantId,
    unitId,
    archiveMode = DEFAULT_ARCHIVE_MODE,
  } = params;
  return useQuery({
    // archiveMode is in the key so switching Current/Archived/All never serves
    // a cached list from the wrong mode.
    queryKey: ["contracts", { page, pageSize, search, state, tenantId, unitId, archiveMode }],
    enabled,
    queryFn: async () => {
      const { from, to } = pageRange(page, pageSize);
      const { rows, count, recovered } = await fetchContractRange(
        { search, state, tenantId, unitId, archiveMode },
        from,
        to,
      );
      try {
        return { items: await attachContractRelations(rows), count };
      } catch (relationError) {
        // A failure after a recovered range miss has already spent its bounded
        // extra requests; mark it so React Query does not multiply them.
        throw recovered ? markNonRetryableQueryError(relationError) : relationError;
      }
    },
  });
}

/**
 * بيانات تصدير العقود: كل الصفوف المطابقة صفحةً صفحة بدل أول 500 فقط.
 */
export async function fetchContractExport(
  params: Omit<ContractListParams, "page" | "pageSize">,
): Promise<{ items: ContractWithRelations[]; count: number; truncated: boolean }> {
  const { rows, count, truncated } = await fetchExportRows((from, to) =>
    fetchContractRange(params, from, to, false),
  );
  return { items: await attachContractRelations(rows), count, truncated };
}

/** استعلام تصدير العقود: كل الصفوف المطابقة، لا أول صفحة. */
export function useContractExport(
  params: Omit<ContractListParams, "page" | "pageSize"> = {},
  enabled = true,
) {
  const { search = "", state, tenantId, unitId, archiveMode = DEFAULT_ARCHIVE_MODE } = params;
  return useQuery({
    queryKey: ["contracts", "export", { search, state, tenantId, unitId, archiveMode }],
    enabled,
    queryFn: () => fetchContractExport({ search, state, tenantId, unitId, archiveMode }),
  });
}
