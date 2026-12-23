import type { PoolClient } from "pg";
import { afterAll, describe, expect, test } from "vitest";

import { checkEarlyNullReturn, checkNoCorrelatedSubqueries } from "@/db/invoiceMonthSummaryShape";
import { closePool, withRollback } from "@/db/testDb";

afterAll(closePool);

/**
 * يقرأ جسم الدالة `public.get_invoice_month_summary(integer, uuid)` من `pg_proc.prosrc`.
 */
async function loadFunctionBody(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ prosrc: string }>(
    `select prosrc from pg_proc where oid = 'public.get_invoice_month_summary(integer, uuid)'::regprocedure`,
  );
  return rows[0].prosrc;
}

describe("get_invoice_month_summary catalog shape guard (FR-A5)", () => {
  test("Rule (a): returns early on NULL property before any invoice_items or units reference", async () => {
    await withRollback(async (client) => {
      const result = checkEarlyNullReturn(await loadFunctionBody(client));
      expect(result.ok, result.reason).toBe(true);
    });
  });

  test("Rule (b): contains no exists(select ...) or parenthesised aggregate subquery", async () => {
    await withRollback(async (client) => {
      const result = checkNoCorrelatedSubqueries(await loadFunctionBody(client));
      expect(result.ok, result.reason).toBe(true);
    });
  });
});
