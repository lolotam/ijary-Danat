-- تراجع عن الترحيل 360 (spec 003 PR A): يعيد هذا الملف نص الدالة
-- public.get_invoice_month_summary كما نصّت عليه الترحيل 302 حرفياً، عبر
-- CREATE OR REPLACE FUNCTION فقط — دون أي منح أو سحب امتيازات، لأن الاستبدال
-- يحفظ الملكية والامتيازات القائمة.
--
-- شروط الاسترجاع (جميعها لازم قبل التطبيق):
-- 1. موافقة المالك الصريحة في لحظة التنفيذ نفسها.
-- 2. نسخة pg_dump حديثة نُفِّذ التحقق منها بنجاح.
-- 3. مطابقة مجاميع SHA-256 للملفات المراجَعة مع بايتات الخادم قبل الاستخدام.
-- 4. تطبيق هذا الملف المراجَع وحده عبر psql -v ON_ERROR_STOP=1.
-- 5. بعد نجاح التطبيق يُرسل `notify pgrst, 'reload schema';` ثم تُقارن تعريف
--    الدالة وامتيازاتها ونتائج الأشهر الاثني عشر قبل الإعلان عن نجاح الاسترجاع.
--
-- تنبيه: هذا الاسترجاع يزيل تحسين الأداء الوارد في الترحيل 360، فتعود زمن
-- الاستعلام القديم (قد يبلغ دقائق على الأرشيف الكبير). شكل الواجهة
-- والامتيازات ونتائج الأعمدة الستة تبقى كما هي.
--
-- هذا الملف خارج db/migrations/ ولا يدخل تسلسل الترحيلات؛ لا يُطبَّق إلا
-- يدوياً بعد المراجعة وداخل إجراء الاسترجاع المعتمد في deploy/ijary/README.md.

/** يحسب الملخص الشهري للفواتير ضمن سنة محددة للشركة الحالية. */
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

  return query
  with rent as (
    select ii.invoice_id, u.property_id, ii.amount
      from public.invoice_items ii
      join public.units u on u.company_id = v_company_id and u.id = ii.unit_id
     where ii.company_id = v_company_id and not ii.is_extra_charge and not ii.is_concession
  ),
  shares as (
    select i.id, i.period_month, i.total, i.paid, i.balance, i.state,
           (p_property_id is null or exists (select 1 from rent r where r.invoice_id = i.id and r.property_id = p_property_id)) as touches,
           case when p_property_id is null then 1::numeric
                else coalesce((select sum(r.amount) from rent r where r.invoice_id = i.id and r.property_id = p_property_id)
                              / nullif((select sum(r.amount) from rent r where r.invoice_id = i.id), 0), 0)
           end as share
      from public.invoices i
     where i.company_id = v_company_id and i.period_year = p_year
  )
  select m.month, count(s.id) filter (where s.touches),
         round(coalesce(sum(s.total * s.share), 0), 3),
         round(coalesce(sum(s.paid * s.share), 0), 3),
         round(coalesce(sum(s.balance * s.share), 0), 3),
         count(s.id) filter (where s.touches and s.state = 'overdue')
    from generate_series(1, 12) as m(month)
    left join shares s on s.period_month = m.month
   group by m.month
   order by m.month;
end;
$$;
