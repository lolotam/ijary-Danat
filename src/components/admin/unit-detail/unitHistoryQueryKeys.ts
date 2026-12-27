import { UNIT_HISTORY_PAGE_SIZE } from "@/components/admin/unit-detail/useUnitHistoryPage";
import type { ArchiveMode } from "@/hooks/archiveMode";

/** جذر مفاتيح استعلامات العقود في `removeQueries`. */
export const CONTRACTS_CACHE_ROOT = ["contracts"] as const;

/** جذر مفاتيح استعلامات الفواتير في `removeQueries`. */
export const INVOICES_CACHE_ROOT = ["invoices"] as const;

/**
 * جذر مفاتيح سجل دفعات الوحدة (RPC `unit_payments`)؛ مقطع `unit` يفصله عن بقية
 * مفاتيح المدفوعات حتى لا تمس الإحالة قوائم أخرى.
 */
export const PAYMENTS_UNIT_CACHE_ROOT = ["payments", "unit"] as const;

/** نمطا أرشفة تبويب العقود اللذان يُخليان معاً عند سحب القراءة؛ `all` لا يُمس. */
const CONTRACT_TAB_ARCHIVE_MODES: readonly ArchiveMode[] = ["current", "archived"];

/**
 * يطابق مفاتيح صفحات عقود هذه الوحدة ضمن أنماط الأرشفة المعطاة فقط وبلا
 * مرشّحات إضافية (`state` أو `tenantId` أو بحث)، فلا تُطابق التصدير أو بطاقة
 * العقد النشط أو وحدات أخرى. `excludePage` يستثني الصفحة المحمّلة طازجةً.
 */
function isUnitContractsScopedPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  archiveModes: readonly ArchiveMode[],
  excludePage?: number,
): boolean {
  if (queryKey[0] !== CONTRACTS_CACHE_ROOT[0]) return false;
  const keyParams = queryKey[1];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  if (excludePage !== undefined && filters.page === excludePage) return false;
  return (
    filters.unitId === unitId &&
    archiveModes.some((mode) => filters.archiveMode === mode) &&
    filters.pageSize === UNIT_HISTORY_PAGE_SIZE &&
    filters.state === undefined &&
    filters.tenantId === undefined &&
    (filters.search === undefined || filters.search === "")
  );
}

/** يطابق صفحة عقود هذه الوحدة في نمط الأرشفة نفسه فقط، لتصحيح العدد بعد التقليص. */
export function isUnitContractsPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  archiveMode: ArchiveMode,
  excludePage?: number,
): boolean {
  return isUnitContractsScopedPageKey(queryKey, unitId, [archiveMode], excludePage);
}

/**
 * يطابق صفحات عقود هذه الوحدة في نمطي التبويب (`current` و`archived`) معاً عند
 * سحب إذن القراءة، دون المساس بمفاتيح `all` أو وحدة أخرى أو التصدير.
 */
export function isUnitContractsRevocationKey(
  queryKey: readonly unknown[],
  unitId: string,
): boolean {
  return isUnitContractsScopedPageKey(queryKey, unitId, CONTRACT_TAB_ARCHIVE_MODES);
}

/** يتحقق أن ترتيب المفتاح افتراضي لتبويب الوحدة: `created_at` تنازلياً أو غيابه. */
function hasDefaultInvoiceSort(filters: Record<string, unknown>): boolean {
  return (
    (filters.sortField === undefined || filters.sortField === "created_at") &&
    (filters.sortAsc === undefined || filters.sortAsc === false)
  );
}

/**
 * يتحقق أن مرشّحات المفتاح هي مرشّحات تبويب فواتير الوحدة وحدها: `lineUnitId`
 * الوحدة وحجم صفحة سجل الوحدة بلا `unitId` المباشر أو حالة أو خصام أو فترة أو
 * عقار أو عقد أو بحث أو `fetchAll`.
 */
function matchesUnitInvoicesTabFilters(filters: Record<string, unknown>, unitId: string): boolean {
  return (
    filters.lineUnitId === unitId &&
    filters.pageSize === UNIT_HISTORY_PAGE_SIZE &&
    filters.contractId === undefined &&
    filters.disputed === undefined &&
    !filters.fetchAll &&
    filters.overdue === undefined &&
    filters.periodMonth === undefined &&
    filters.periodYear === undefined &&
    filters.propertyId === undefined &&
    (filters.search === undefined || filters.search === "") &&
    filters.state === undefined &&
    filters.tenantId === undefined &&
    filters.unitId === undefined
  );
}

/**
 * يطابق صفحات فواتير هذه الوحدة غير المرشّحة (`lineUnitId` وحده) وبالترتيب
 * الافتراضي فقط، لأن التصحيح وسحب القراءة يخصّان تبويب الوحدة وحده؛ `excludePage`
 * يستثني الصفحة المحمّلة طازجةً.
 */
export function isUnitInvoicesPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  excludePage?: number,
): boolean {
  if (queryKey[0] !== INVOICES_CACHE_ROOT[0]) return false;
  const keyParams = queryKey[1];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  if (excludePage !== undefined && filters.page === excludePage) return false;
  return hasDefaultInvoiceSort(filters) && matchesUnitInvoicesTabFilters(filters, unitId);
}

/**
 * يطابق صفحة دفعات هذه الوحدة (RPC `unit_payments`) فقط، لأن التصحيح وسحب
 * القراءة يخصّان صفحات هذه الوحدة وحدها؛ `excludePage` يستثني الصفحة المحمّلة طازجةً.
 */
export function isUnitPaymentsPageKey(
  queryKey: readonly unknown[],
  unitId: string,
  excludePage?: number,
): boolean {
  if (queryKey[0] !== PAYMENTS_UNIT_CACHE_ROOT[0] || queryKey[1] !== PAYMENTS_UNIT_CACHE_ROOT[1])
    return false;
  const keyParams = queryKey[2];
  if (typeof keyParams !== "object" || keyParams === null) return false;
  const filters = keyParams as Record<string, unknown>;
  if (excludePage !== undefined && filters.page === excludePage) return false;
  return filters.unitId === unitId && filters.pageSize === UNIT_HISTORY_PAGE_SIZE;
}
