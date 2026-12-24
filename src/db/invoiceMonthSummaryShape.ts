/**
 * قواعد فحص شكل الدالة `public.get_invoice_month_summary` لضمان عدم عودة
 * المسح المتكرّر أو تأخير الخروج المبكر عند غياب العقار (FR-A5).
 *
 * Shared between the fast unit mutation suite (`invoiceMonthSummaryShape.test.ts`)
 * and the catalog SQL test (`invoiceMonthSummaryShape.sqltest.ts`) so both verify
 * the exact same rules.
 */

export interface ShapeCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * يزيل تعليقات SQL ويُطبّع المسافات وحالة الأحرف لتحصين الفحص ضد إعادة التنسيق غير المؤثرة.
 */
export function normalizeSqlBody(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * يستخرج جسم الدالة بين `$$ ... $$` انطلاقاً من سطر `create or replace function`.
 *
 * Ignores file header comments so comment-only edits above the function definition
 * cannot affect extraction.
 */
export function extractFunctionBodyFromSql(sqlFileContent: string): string {
  // Anchor to line start so mentions of `CREATE OR REPLACE FUNCTION` inside `--`
  // header comments cannot hijack extraction before the real statement.
  const createMatch = /^[ \t]*create\s+or\s+replace\s+function\b/im.exec(sqlFileContent);
  if (!createMatch) {
    throw new Error("Could not locate `create or replace function` in SQL file");
  }
  const fromCreate = sqlFileContent.slice(createMatch.index);
  const match = /\$([a-zA-Z0-9_]*)\$([\s\S]*?)\$\1\$/.exec(fromCreate);
  if (!match) {
    throw new Error(
      "Could not locate dollar-quoted function body after `create or replace function`",
    );
  }
  return match[2];
}

/**
 * يتحقّق من القاعدة (أ): وجود خروج مبكر لفرع `p_property_id is null` قبل أول
 * إشارة إلى جدولي `invoice_items` أو `units`، مع السماح باستخدام CTE خاصة بالفواتير فقط.
 */
export function checkEarlyNullReturn(source: string): ShapeCheckResult {
  const body = normalizeSqlBody(source);

  const firstItemsIdx = body.search(/\binvoice_items\b/);
  const firstUnitsIdx = body.search(/\bunits\b/);
  const rentTableStart = [firstItemsIdx, firstUnitsIdx]
    .filter((idx) => idx >= 0)
    .reduce((min, idx) => Math.min(min, idx), Number.POSITIVE_INFINITY);

  const beforeRent = Number.isFinite(rentTableStart) ? body.slice(0, rentTableStart) : body;
  const nullGuardMatch = /if\s+\(?\s*p_property_id\s+is\s+null\s*\)?\s+then\b/.exec(beforeRent);
  if (!nullGuardMatch) {
    return {
      ok: false,
      reason:
        "Rule (a): expected an `if p_property_id is null then` guard before any reference to `invoice_items` or `units`",
    };
  }

  const afterGuard = beforeRent.slice(nullGuardMatch.index + nullGuardMatch[0].length);
  const earlyReturnQueryIdx = afterGuard.search(/\breturn\s+query\b/);
  if (earlyReturnQueryIdx < 0) {
    return {
      ok: false,
      reason:
        "Rule (a): expected an early `return query` inside the NULL-property branch before any reference to `invoice_items` or `units`",
    };
  }

  const afterEarlyQuery = afterGuard.slice(earlyReturnQueryIdx);
  if (!/\breturn\s*;/.test(afterEarlyQuery)) {
    return {
      ok: false,
      reason:
        "Rule (a): expected an explicit `return;` after the early NULL-property `return query` before any rent aggregation",
    };
  }

  return { ok: true };
}

/**
 * يستخرج جميع الاستعلامات الفرعية المحاطة بأقواس `(select ...)` مع تتبّع عمق الأقواس
 * وتخطّي تعريفات CTE المسبوقة بـ `as `.
 */
function findScalarSelectSubqueries(body: string): string[] {
  const subqueries: string[] = [];
  const openPattern = /\(\s*select\b/g;
  let match: RegExpExecArray | null;

  while ((match = openPattern.exec(body)) !== null) {
    const startIdx = match.index;
    const prefix = body.slice(0, startIdx).trimEnd();
    // Skip CTE definitions like `rent as (select ...)`, `as materialized (...)`,
    // or `as not materialized (...)` so grouped CTEs stay allowed.
    if (/\bas(?:\s+(?:not\s+)?materialized)?$/.test(prefix)) {
      continue;
    }

    let depth = 0;
    let endIdx = -1;
    for (let i = startIdx; i < body.length; i += 1) {
      if (body[i] === "(") {
        depth += 1;
      } else if (body[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }

    if (endIdx > startIdx) {
      subqueries.push(body.slice(startIdx, endIdx + 1));
    }
  }

  return subqueries;
}

/**
 * يتحقّق من القاعدة (ب): خلوّ الدالة من أي استعلام فرعي مرتبط سواء `exists (select ...)`
 * أو استعلام فرعي `(select ...)` يحتوي على دالة تجميع، بصرف النظر عن أسماء CTE.
 */
export function checkNoCorrelatedSubqueries(source: string): ShapeCheckResult {
  const body = normalizeSqlBody(source);

  if (/\bexists\s*\(\s*select\b/.test(body)) {
    return {
      ok: false,
      reason: "Rule (b): found `exists (select ...)` subquery",
    };
  }

  const aggregatePattern = /\b(?:sum|count|avg|min|max)\s*\(/;
  for (const subquery of findScalarSelectSubqueries(body)) {
    if (aggregatePattern.test(subquery)) {
      return {
        ok: false,
        reason: `Rule (b): found parenthesised aggregate subquery: ${subquery.slice(0, 120)}`,
      };
    }
  }

  return { ok: true };
}
