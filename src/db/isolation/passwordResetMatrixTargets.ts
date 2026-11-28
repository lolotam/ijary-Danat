import {
  buildScopedInsert,
  type ColumnSetMap,
  type CompanyTableTarget,
} from "@/db/isolation/seedGraphHelpers";

/**
 * يبني أهداف مصفوفة العزل لجداول الاستعادة برمز (ترحيل 345).
 *
 * All three tables are reachable only through `company_service`; the matrix
 * verifies that one company can neither read, change nor plant rows for
 * another. The events log is append-only, so its update probe touches a
 * column the role cannot change either way.
 */
export function buildPasswordResetMatrixTargets(
  companyId: string,
  adminId: string,
  colMap: ColumnSetMap,
): CompanyTableTarget[] {
  const targets: CompanyTableTarget[] = [];

  if (colMap.has("password_reset_codes")) {
    targets.push({
      table: "password_reset_codes",
      whereSql: "company_id = $1",
      whereParams: [companyId],
      updateSetSql: "consumed_at = now()",
      updateParams: [companyId],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "password_reset_codes", foreignCid, {
          company_id: foreignCid,
          user_id: adminId,
          audience: "staff",
          identifier_hash: "ih",
        }),
    });
  }

  if (colMap.has("password_reset_events")) {
    targets.push({
      table: "password_reset_events",
      whereSql: "company_id = $1",
      whereParams: [companyId],
      updateSetSql: "client_ip = 'x'",
      updateParams: [companyId],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "password_reset_events", foreignCid, {
          company_id: foreignCid,
          kind: "request",
          account_key: "k",
        }),
    });
  }

  if (colMap.has("password_reset_inflight")) {
    targets.push({
      table: "password_reset_inflight",
      whereSql: "company_id = $1",
      whereParams: [companyId],
      updateSetSql: "reserved_until = now()",
      updateParams: [companyId],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "password_reset_inflight", foreignCid, {
          company_id: foreignCid,
          user_id: adminId,
          owner_id: adminId,
          reserved_until: "2099-01-01T00:00:00Z",
        }),
    });
  }

  return targets;
}
