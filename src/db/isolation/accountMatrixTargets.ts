import { randomUUID } from "node:crypto";

import {
  buildScopedInsert,
  type ColumnSetMap,
  type CompanyTableTarget,
} from "@/db/isolation/seedGraphHelpers";

/**
 * يبني أهداف مصفوفة العزل لجداول حساب المستخدم وبريد الشركة: رموز إعادة تعيين
 * كلمة المرور، ورموز استرداد المصادقة الثنائية، وحجوزات بريد الاختبار.
 *
 * Split from `companyMatrixTargets.ts` to keep that file under the size
 * ceiling; each table is added only once its migration exists.
 */
export function buildAccountMatrixTargets(
  cid: string,
  adminId: string,
  colMap: ColumnSetMap,
): CompanyTableTarget[] {
  const targets: CompanyTableTarget[] = [];

  if (colMap.has("password_reset_tokens")) {
    targets.push({
      table: "password_reset_tokens",
      whereSql: "company_id = $1",
      whereParams: [cid],
      updateSetSql: "used_at = now()",
      updateParams: [cid],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "password_reset_tokens", foreignCid, {
          company_id: foreignCid,
          user_id: adminId,
          token_hash: `x-${randomUUID().replace(/-/g, "")}`,
          expires_at: "2027-01-01T00:00:00Z",
        }),
    });
  }

  if (colMap.has("mfa_recovery_codes")) {
    targets.push({
      table: "mfa_recovery_codes",
      whereSql: "company_id = $1",
      whereParams: [cid],
      updateSetSql: "used_at = now()",
      updateParams: [cid],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "mfa_recovery_codes", foreignCid, {
          company_id: foreignCid,
          user_id: adminId,
          code_hash: `x-${randomUUID().replace(/-/g, "")}`,
        }),
    });
  }

  if (colMap.has("email_test_reservations")) {
    targets.push({
      table: "email_test_reservations",
      whereSql: "company_id = $1",
      whereParams: [cid],
      updateSetSql: "recipient = 'mutated@x.test'",
      updateParams: [cid],
      buildCrossCompanyInsert: (foreignCid, cm) =>
        buildScopedInsert(cm, "email_test_reservations", foreignCid, {
          company_id: foreignCid,
          actor_id: adminId,
          recipient: "cross@x.test",
          option: "platform",
        }),
    });
  }

  return targets;
}
