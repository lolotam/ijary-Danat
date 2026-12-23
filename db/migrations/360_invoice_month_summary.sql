-- Migration 360: Replace `public.get_invoice_month_summary` with grouped rent
-- aggregation (spec 003, PR A).
--
-- What this migration does (idempotent, single atomic statement):
-- 1. CREATE OR REPLACE of only the first function of migration 302 — the
--    signature, `STABLE`, `SECURITY DEFINER`, `search_path`, the
--    `COMPANY_REQUIRED` and `invoices.read` guards, ownership and grants are
--    kept exactly as 302 installed them.
-- 2. The NULL-property branch returns whole-invoice figures and exits before
--    any invoice_items or units work, so clearing the property filter never
--    scans rent.
-- 3. The property branch groups the year's qualifying rent once by invoice and
--    property, sums those groups per invoice, and derives each property's
--    share as its rent group over the invoice's qualifying rent total.
--
-- Why:
-- The 302 body touched the rent CTE up to three times per invoice (an
-- exists() touch test and two sum() subqueries inside the shares CTE), so its
-- cost grew with invoices × rent lines; this form groups that rent once
-- instead. Reference timings of the grouped prototype, together with their
-- limits, are recorded in spec 003, "Success criteria and evidence limits"
-- (SC-A). The figures are unchanged in every case, including zero-denominator
-- invoices, which keep their touch and overdue counts with zero money.
--
-- No grant or revoke here: CREATE OR REPLACE preserves 302's ACLs.
-- Recovery: specs/003-performance-first-fixes/360_invoice_month_summary.down.sql
-- restores the 302 body; expect the old latency to return.

/** يحسب الملخص الشهري للفواتير لسنة محددة للشركة الحالية؛ وبعقارٍ محدد يعيد حصة ذلك العقار من إجمالي الفواتير حسب إيجاره المؤهَّل. */
create or replace function public.get_invoice_month_summary(p_year integer, p_property_id uuid default null)
returns table(month integer, count bigint, total numeric, paid numeric, outstanding numeric, overdue bigint)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_company_id uuid := public.current_company_id();
begin
  if v_company_id is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  if auth.role() = 'authenticated' then
    if not public.has_permission(auth.uid(), 'invoices.read') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
  elsif auth.role() not in ('company_service', 'service_role') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- بدون عقار تعود أرقام الفواتير الكاملة ونخرج مبكراً: أي عمل على بنود الإيجار هنا
  -- هدرٌ محض، إذ كان مسح الإيجار المتكرر هو سبب بطء البطاقات عند مسح التصفية.
  if p_property_id is null then
    return query
    select m.month, count(i.id),
           round(coalesce(sum(i.total), 0), 3),
           round(coalesce(sum(i.paid), 0), 3),
           round(coalesce(sum(i.balance), 0), 3),
           count(i.id) filter (where i.state = 'overdue')
      from generate_series(1, 12) as m(month)
      left join public.invoices i
             on i.company_id = v_company_id
            and i.period_year = p_year
            and i.period_month = m.month
     group by m.month
     order by m.month;
    return;
  end if;

  -- بعقار يُجمع الإيجار المؤهَّل لفواتير السنة مرة واحدة حسب الفاتورة والعقار، بدل
  -- إعادة مسحه لكل فاتورة على حدة. كل بند يُشترط على شركته عبر وحدته، والبنود
  -- بلا وحدة أو برسم إضافي أو امتياز لا تؤسس الانتماء ولا تدخل مجموعي الإيجار.
  -- الحصة هي إيجار العقار على إجمالي إيجار الفاتورة؛ المقام الصفري يعطي صفراً
  -- مالياً مع بقاء العدّ والتأخر لأن الانتماء يُحدَّد بوجود المجموعة لا بمقدارها.
  return query
  with year_invoices as (
    select i.id as invoice_id, i.period_month, i.total, i.paid, i.balance, i.state
      from public.invoices i
     where i.company_id = v_company_id and i.period_year = p_year
  ),
  rent_lines as (
    select ii.invoice_id, u.property_id, ii.amount
      from year_invoices yi
      join public.invoice_items ii on ii.invoice_id = yi.invoice_id and ii.company_id = v_company_id
      join public.units u on u.company_id = v_company_id and u.id = ii.unit_id
     where not ii.is_extra_charge and not ii.is_concession
  ),
  rent as (
    select rl.invoice_id, rl.property_id, sum(rl.amount) as amount
      from rent_lines rl
     group by rl.invoice_id, rl.property_id
  ),
  totals as (
    select r.invoice_id, sum(r.amount) as amount
      from rent r
     group by r.invoice_id
  ),
  shares as (
    select yi.invoice_id, yi.period_month, yi.total, yi.paid, yi.balance, yi.state,
           (p.invoice_id is not null) as touches,
           coalesce(p.amount / nullif(t.amount, 0), 0) as share
      from year_invoices yi
      left join totals t on t.invoice_id = yi.invoice_id
      left join rent p on p.invoice_id = yi.invoice_id and p.property_id = p_property_id
  )
  select m.month, count(s.invoice_id) filter (where s.touches),
         round(coalesce(sum(s.total * s.share), 0), 3),
         round(coalesce(sum(s.paid * s.share), 0), 3),
         round(coalesce(sum(s.balance * s.share), 0), 3),
         count(s.invoice_id) filter (where s.touches and s.state = 'overdue')
    from generate_series(1, 12) as m(month)
    left join shares s on s.period_month = m.month
   group by m.month
   order by m.month;
end;
$$;
