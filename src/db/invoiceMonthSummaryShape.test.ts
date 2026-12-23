import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  checkEarlyNullReturn,
  checkNoCorrelatedSubqueries,
  extractFunctionBodyFromSql,
} from "@/db/invoiceMonthSummaryShape";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * يقرأ جسم الدالة من ملف SQL انطلاقاً من `create or replace function` لتفادي التأثر بتعليقات الترويسة.
 */
function readBody(relativePath: string): string {
  const content = readFileSync(resolve(REPO_ROOT, relativePath), "utf8");
  return extractFunctionBodyFromSql(content);
}

describe("invoiceMonthSummaryShape rules and mutation checks (FR-A5)", () => {
  const body302 = readBody("specs/003-performance-first-fixes/360_invoice_month_summary.down.sql");
  const body360 = readBody("db/migrations/360_invoice_month_summary.sql");

  test("passes migration 360 verbatim on both rules", () => {
    expect(checkEarlyNullReturn(body360)).toEqual({ ok: true });
    expect(checkNoCorrelatedSubqueries(body360)).toEqual({ ok: true });
  });

  test("Rule (a) allows a NULL-property branch that starts with an invoice-only WITH CTE", () => {
    const withInvoiceCte = body360.replace(
      /if p_property_id is null then\s+return query\s+select/i,
      `if p_property_id is null then
        return query
        with inv_only as (
          select i.id, i.period_month, i.total, i.paid, i.balance, i.state
            from public.invoices i
           where i.company_id = v_company_id and i.period_year = p_year
        )
        select`,
    );
    expect(withInvoiceCte).not.toBe(body360);
    expect(checkEarlyNullReturn(withInvoiceCte)).toEqual({ ok: true });
    expect(checkNoCorrelatedSubqueries(withInvoiceCte)).toEqual({ ok: true });
  });

  test("extractFunctionBodyFromSql skips header comments containing create or replace function and $$ blocks", () => {
    const sql = [
      "-- Notes mentioning create or replace function public.fake()",
      "-- Example body: $$ select 'from comment'; $$",
      "create or replace function public.real_fn()",
      "returns void language plpgsql as $$",
      "begin return; end;",
      "$$;",
    ].join("\n");
    expect(extractFunctionBodyFromSql(sql).trim()).toBe("begin return; end;");
  });

  const withoutExists = body302.replace(/exists\s*\(\s*select[^)]*\)/gi, "true");
  const withoutExistsRenamed = withoutExists.replace(/\brent\b/g, "r_all");
  const withoutExistsRenamedCoalesced = withoutExistsRenamed.replace(
    /select sum\(([^)]+)\)/g,
    "select coalesce(sum($1), 0)",
  );

  test("chained 302 mutation applies all three replacements", () => {
    expect(withoutExists).not.toBe(body302);
    expect(withoutExistsRenamed).not.toBe(withoutExists);
    expect(withoutExistsRenamedCoalesced).not.toBe(withoutExistsRenamed);
  });

  test.each([
    {
      name: "migration 302 verbatim",
      body: body302,
      base: undefined,
      expectEarlyReturn: false,
      expectNoSubqueries: false,
      expectSubqueryReason: undefined,
    },
    {
      name: "migration 302 with exists removed and CTE renamed from rent to r_all",
      body: withoutExists.replace(/\brent\b/g, "r_all"),
      base: withoutExists,
      expectEarlyReturn: false,
      expectNoSubqueries: false,
      expectSubqueryReason: /parenthesised aggregate subquery/,
    },
    {
      name: "migration 302 with exists removed and select sum( replaced by select coalesce(sum(",
      body: withoutExists.replace(/select sum\(([^)]+)\)/g, "select coalesce(sum($1), 0)"),
      base: withoutExists,
      expectEarlyReturn: false,
      expectNoSubqueries: false,
      expectSubqueryReason: /parenthesised aggregate subquery/,
    },
    {
      name: "migration 302 with exists removed and rent renamed plus coalesce(sum(",
      body: withoutExistsRenamedCoalesced,
      base: body302,
      expectEarlyReturn: false,
      expectNoSubqueries: false,
      expectSubqueryReason: /parenthesised aggregate subquery/,
    },
    {
      name: "migration 360 with early NULL-return block removed",
      body: body360.replace(/if p_property_id is null then[\s\S]*?return;\s*end if;/i, ""),
      base: body360,
      expectEarlyReturn: false,
      expectNoSubqueries: true,
      expectSubqueryReason: undefined,
    },
    {
      name: "migration 360 with rent CTE declared as materialized",
      body: body360.replace(/\brent as \(/i, "rent as materialized ("),
      base: body360,
      expectEarlyReturn: true,
      expectNoSubqueries: true,
      expectSubqueryReason: undefined,
    },
    {
      name: "migration 360 with totals CTE declared as not materialized",
      body: body360.replace(/\btotals as \(/i, "totals as not materialized ("),
      base: body360,
      expectEarlyReturn: true,
      expectNoSubqueries: true,
      expectSubqueryReason: undefined,
    },
  ])(
    "mutation: $name",
    ({ body, base, expectEarlyReturn, expectNoSubqueries, expectSubqueryReason }) => {
      if (base !== undefined) {
        expect(body).not.toBe(base);
      }
      expect(checkEarlyNullReturn(body).ok).toBe(expectEarlyReturn);
      const subqueryResult = checkNoCorrelatedSubqueries(body);
      expect(subqueryResult.ok).toBe(expectNoSubqueries);
      if (expectSubqueryReason) {
        expect(subqueryResult.reason ?? "").toMatch(expectSubqueryReason);
      }
    },
  );
});
