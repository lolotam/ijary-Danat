-- ترحيل 361: ترشيح سجل الوحدة وترقيمه (spec 003 · PR C).
-- Migration 361: Unit history filters and paging support (spec 003, PR C).
--
-- بالعربية: يضيف هذا الملف فهرسين جزئيين ودالة قراءة واحدة لدفعات الوحدة:
-- 1. `invoice_items_company_unit_invoice_idx` على
--    `invoice_items (company_id, unit_id, invoice_id)` للوحدات الظاهرة في بنود
--    الفواتير (الفواتير المجمّعة شاملة)، و`payments_company_unit_idx` على
--    `payments (company_id, unit_id)` للدفعات المرتبطة بالوحدة مباشرة.
--    البناءان عاديّان بلا `CONCURRENTLY`، أي أنهما يحتجزان الكتابة على الجدول من
--    لحظة أخذ القفل حتى `commit` الصريح أسفل الملف؛ نافذة قليلة الكتابة بعد
--    موافقة المالك شرط أساسي للإطلاق.
-- 2. الدالة `public.unit_payments(p_unit_id uuid)` تعيد اتحاد الدفعات المرتبطة
--    بالوحدة مباشرة والدفعات الموصولة عبر `payment_allocations` ←
--    `invoice_items`. الوظيفة `SECURITY INVOKER` فسياسات RLS (وبوابات الوحدات
--    من 339/340) هي حارس الشركة الوحيد، والسياق الغائب يعيد صفر صفوف بلا خطأ.
--    لا تحمل الدالة أي `ORDER BY` داخلي: الطلبات الخارجية (`created_at DESC,
--    id DESC` في المنادى ثم `.range`) هي التي ترتّب، وPostgREST يطبّق الترتيب
--    المطلوب قبل النطاق؛ إسقاط الترتيب الداخلي يمنع `SELECT count(*) FROM
--    public.unit_payments($1)` من تنفيذ فرز كامل لا يحتاجه العدّ.
--
-- English: the two partial indexes stop unit-scoped history filters from
-- scanning the whole Company's rows; the function returns the union of the
-- unit's directly linked payments and its allocated-through-invoice-lines
-- payments, once per payment at its full amount, whatever its status. A NULL
-- unit matches nothing. The function applies NO internal `ORDER BY`: callers
-- order externally (PostgREST applies `.order("created_at" desc).order("id" desc)`
-- before `.range()`, and SQL callers add their own order), so a bare
-- `count(*)` over the function never pays for a sort it discards.
--
-- التراجع عند فشل التطبيق قبل الإتمام: الملف كله معاملة واحدة صريحة، ويعمل psql
-- بالخيار -v ON_ERROR_STOP=1 فيخرج عند أول خطأ ويتراجع الـ commit المعلّق تلقائياً
-- عند قطع الاتصال، فلا يبقى فهرس ولا دالة ولا امتياز جزئي. Rollback on
-- pre-commit failure: the whole file is one explicit transaction; psql with
-- ON_ERROR_STOP=1 exits on the first error and the open transaction rolls back
-- on disconnect, leaving no partial index, function or grant.
--
-- إلزامي قبل إعادة المحاولة: تحقّق في الكتالوج أن الكائنات الثلاثة المسمّاة غير
-- موجودة، وصحّح سبب الفشل، ثم أعد تطبيق الملف المراجَع بأكمله مرة واحدة، ولا
-- تعيد تنفيذ العبارات اللاحقة منفردة أبداً. Mandatory before retrying: verify
-- in the catalog that none of the three named objects exist, resolve the
-- cause, then retry the whole reviewed file once; never replay only the later
-- statements.
--
-- بعد نجاح الـ commit يُرسل `notify pgrst, 'reload schema';` (مضمّن أسفل الملف)
-- كي يحدّث PostgREST ذاكرة المخططات. After a successful commit the notify
-- statement at the bottom of the file reloads the PostgREST schema cache.
--
-- الاسترجاع: specs/003-performance-first-fixes/361_unit_history.down.sql يُسقط
-- الكائنات الثلاثة الجديدة فقط دون cascade. Recovery: the reviewed down file
-- drops only the new objects, without cascade.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

-- Units appear on invoice lines for consolidated invoices (header unit NULL),
-- so the unit index lives on `invoice_items` and carries `invoice_id` to make
-- the allocation join an index-only lookup.
create index if not exists invoice_items_company_unit_invoice_idx
  on public.invoice_items (company_id, unit_id, invoice_id)
  where unit_id is not null;

-- Direct unit payments only: rows with a NULL unit are not part of any unit's
-- history and stay out of the index.
create index if not exists payments_company_unit_idx
  on public.payments (company_id, unit_id)
  where unit_id is not null;

/**
 * يعيد دفعات الوحدة المطلوبة عبر الربط المباشر أو عبر تخصيصات الفواتير التي
 * تحمل بنداً للوحدة؛ مقيداً بسياق الشركة وصلاحياتها عبر RLS. بلا ترتيب داخلي:
 * المنادي هو من يرتّب (`created_at DESC, id DESC`) خارج الدالة، فيبقى `count(*)`
 * عليها بلا فرز.
 */
create or replace function public.unit_payments(p_unit_id uuid)
returns setof public.payments
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with direct_ids as (
    select p.company_id, p.id
      from public.payments p
     where p_unit_id is not null
       and p.unit_id = p_unit_id
  ),
  allocated_ids as (
    select pa.company_id, pa.payment_id as id
      from public.invoice_items ii
      join public.payment_allocations pa
        on pa.company_id = ii.company_id
       and pa.invoice_id = ii.invoice_id
     where p_unit_id is not null
       and ii.unit_id = p_unit_id
  ),
  matched as (
    select id, company_id from direct_ids
    union
    select id, company_id from allocated_ids
  )
  select p.*
    from public.payments p
    join matched m
      on m.company_id = p.company_id
     and m.id = p.id;
$$;

-- A new function is executable by PUBLIC until revoked, so the revoke and the
-- grants sit inside the same transaction as the definition. 302 and 320 use
-- the same three recipients.
revoke all on function public.unit_payments(uuid) from public, anon;
grant execute on function public.unit_payments(uuid)
  to authenticated, company_service, service_role;

commit;

notify pgrst, 'reload schema';
