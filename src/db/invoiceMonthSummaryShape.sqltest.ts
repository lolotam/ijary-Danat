import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يزيل تعليقات SQL ويُطبّع المسافات وحالة الأحرف لتحصين فحص شكل الدالة ضد إعادة التنسيق غير المؤثرة.
 */
function normalizeSqlBody(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * يقرأ جسم الدالة `public.get_invoice_month_summary(integer, uuid)` من `pg_proc.prosrc` ويعيده مطبّعاً.
 */
async function loadNormalizedBody(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ prosrc: string }>(
    `select prosrc from pg_proc where oid = 'public.get_invoice_month_summary(integer, uuid)'::regprocedure`,
  );
  return normalizeSqlBody(rows[0].prosrc);
}

describe("get_invoice_month_summary catalog shape guard (FR-A5)", () => {
  /**
   * Rule (a) — Early NULL-property return before any rent aggregation:
   *   After stripping SQL comments, collapsing whitespace, and lowercasing `pg_proc.prosrc`,
   *   the text before the first `with ` CTE or `invoice_items` reference must contain:
   *     1. an `if p_property_id is null then` guard (optional parentheses around the condition),
   *     2. a `return query` statement inside that guard, and
   *     3. an explicit `return;` statement after that `return query`.
   *
   * Expected to FAIL against migration 302 and PASS against migration 360.
   */
  test("Rule (a): returns early on NULL property before any rent aggregation is referenced", async () => {
    await withRollback(async (client) => {
      const body = await loadNormalizedBody(client);

      const firstWithIdx = body.search(/\bwith\s+/);
      const firstItemsIdx = body.indexOf("invoice_items");
      const rentWorkStart = [firstWithIdx, firstItemsIdx]
        .filter((idx) => idx >= 0)
        .reduce((min, idx) => Math.min(min, idx), Number.POSITIVE_INFINITY);

      const beforeRent = Number.isFinite(rentWorkStart) ? body.slice(0, rentWorkStart) : body;
      const nullGuardMatch = /if\s+\(?\s*p_property_id\s+is\s+null\s*\)?\s+then\b/.exec(beforeRent);
      expect(
        nullGuardMatch,
        "Rule (a): expected an `if p_property_id is null then` guard before any rent CTE or invoice_items reference",
      ).not.toBeNull();

      const afterGuard = beforeRent.slice(
        nullGuardMatch ? nullGuardMatch.index + nullGuardMatch[0].length : 0,
      );
      const earlyReturnQueryIdx = afterGuard.search(/\breturn\s+query\b/);
      expect(
        earlyReturnQueryIdx,
        "Rule (a): expected an early `return query` inside the NULL-property branch before any rent CTE or invoice_items reference",
      ).toBeGreaterThanOrEqual(0);

      const afterEarlyQuery = afterGuard.slice(earlyReturnQueryIdx);
      expect(
        /\breturn\s*;/.test(afterEarlyQuery),
        "Rule (a): expected an explicit `return;` after the early NULL-property `return query` before any rent aggregation",
      ).toBe(true);
    });
  });

  /**
   * Rule (b) — No per-invoice correlated subquery over the rent CTE:
   *   The normalized `pg_proc.prosrc` must NOT contain:
   *     - `exists (select ... from rent ...)`
   *     - `select sum(...) from rent ...`
   *
   * Expected to FAIL against migration 302 and PASS against migration 360.
   */
  test("Rule (b): contains no per-invoice correlated subquery over the rent CTE", async () => {
    await withRollback(async (client) => {
      const body = await loadNormalizedBody(client);

      expect(
        /\bexists\s*\(\s*select\b[^)]*\bfrom\s+rent\b/.test(body),
        "Rule (b): found correlated `exists (select ... from rent ...)` subquery",
      ).toBe(false);
      expect(
        /\bselect\s+sum\s*\([^)]*\)\s*from\s+rent\b/.test(body),
        "Rule (b): found correlated `select sum(...) from rent ...` subquery",
      ).toBe(false);
    });
  });
});
