-- 347_company_delete_two_phase.sql
--
-- الحذف النهائي للشركة الفارغة على مرحلتين: يبدأ الحذف بدالة تضع علامة "الحذف
-- جارٍ" بعد كل الفحوص، ثم يحذف الخادم الملفات العامة، ثم تحذف
-- `platform_delete_empty_company` الشركة، ولا تقبل شركة بلا علامة. ويُلغى الحذف
-- بدالة تمسح العلامة. كلها في معاملة واحدة مع قفل المعرّف المختصر.
--
-- Why:
--   - Storage is outside the database transaction, and public files are gone
--     for good once removed. So the database decides first:
--     `platform_begin_company_deletion` checks the actor, the suspension, the
--     blockers and the typed name under the row lock, then sets
--     `deletion_started_at` and writes `company.delete_started`. Only then does
--     the server remove the public files. While the marker is set the company
--     cannot be restored, archived, activated or renamed (migration 346), so
--     no other admin can bring back a company whose public files are half
--     removed, nor change the name the final delete checks again.
--   - Attempt lease: begin, and every retry, stamps `deletion_attempt_at`.
--     Cancel refuses with `COMPANY_DELETION_BUSY` while the latest attempt is
--     younger than `company_deletion_attempt_lease()` (15 minutes), because
--     the row lock does not cover the storage calls and that attempt may
--     still be removing files. The server stops issuing storage calls 10
--     minutes after it called begin (`COMPANY_DELETION_CLEANUP_BUDGET_MS`),
--     so the 5 minutes between are for a call already in flight. The final
--     delete takes the attempt time its begin returned and refuses it once
--     older than the lease (`COMPANY_DELETION_ATTEMPT_EXPIRED`). A cancel
--     needs the latest attempt, and so every earlier one, to be past its
--     lease; an attempt still inside its lease therefore knows no cancel (and
--     no restore) has happened since its begin. A retry redoes the cleanup
--     under a new lease.
--   - `platform_delete_empty_company` refuses a company without the marker
--     (`COMPANY_DELETION_NOT_STARTED`) and re-checks everything under its own
--     locks. A storage failure leaves the marker set: the super admin retries
--     (begin is idempotent) or cancels (`platform_cancel_company_deletion`,
--     audited `company.delete_cancelled`).
--   - The typed name is compared by one function, `company_confirm_name_matches`,
--     in both begin and delete; the server sends the text as typed. `btrim`
--     with one argument removes spaces only, and nothing else trims it.
--   - D10: user ids are captured before the purge (platform admins excluded),
--     and the `company.delete` audit row is written in the same transaction.
--   - Concurrency: begin and delete lock the company's electricity charges
--     before counting blockers (a concurrent draft finalization commits first
--     and blocks, or waits and finds its row gone). The delete takes a
--     per-slug advisory lock that the companies insert trigger also takes, so
--     a retired slug cannot be claimed while the reservation is uncommitted.
--     The trigger (redefined from 254, logic unchanged) is installed first, in
--     the same transaction as the delete function and its grants, so the
--     delete is never executable while inserts skip the lock.
--   - `storage.objects.owner` references auth.users with no action, so the
--     owner is cleared for the deleted users first. Private buckets are
--     removed by the server best-effort after commit.
--   - The whole file is one explicit transaction: a new function is
--     executable by PUBLIC until its revoke, so they commit together. psql
--     runs with ON_ERROR_STOP=1, so a failure exits before `commit`.
--
-- Rollback:
--   restore tg_guard_company_slug from migration 254;
--   drop function if exists public.platform_delete_empty_company(uuid, text, uuid, timestamptz);
--   drop function if exists public.company_deletion_attempt_lease();
--   drop function if exists public.platform_cancel_company_deletion(uuid, uuid);
--   drop function if exists public.platform_begin_company_deletion(uuid, text, uuid);
--   drop function if exists public.company_check_deletable(public.companies, text);
--   drop function if exists public.company_confirm_name_matches(public.companies, text);

begin;

------------------------------------------------------------
-- 1. Slug reservation and company creation share one lock
------------------------------------------------------------

-- يمنع استخدام المعرّف المختصر المحجوز أو تعديله بعد إنشاء الشركة.
--
-- Unchanged from migration 254 except the advisory lock: an insert takes the
-- per-slug key `platform_delete_empty_company` holds while it reserves the
-- slug, so the reservation check runs only after a concurrent delete of a
-- company with that slug has committed and its reservation is visible.
create or replace function public.tg_guard_company_slug()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended('ijary.company_slug:' || new.slug, 0));
    if exists (select 1 from public.reserved_slugs rs where rs.slug = new.slug) then
      raise exception 'SLUG_RESERVED: company slug "%" is reserved', new.slug
        using errcode = '23514';
    end if;
  end if;

  if tg_op = 'UPDATE' and new.slug is distinct from old.slug then
    raise exception 'SLUG_IMMUTABLE: companies.slug cannot be modified after creation'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.tg_guard_company_slug() from public, anon;

------------------------------------------------------------
-- 2. Shared deletion checks
------------------------------------------------------------

-- هل يطابق الاسم المكتوب اسم الشركة بالعربية أو الإنجليزية بعد قص المسافات من الطرفين؟
--
-- The one comparison begin and delete both use. One-argument `btrim` removes
-- spaces only; tabs and non-breaking spaces stay significant.
create or replace function public.company_confirm_name_matches(
  p_company public.companies,
  p_confirm_name text
)
returns boolean
language sql
immutable
security invoker
set search_path = public
as $$
  select coalesce(btrim(p_confirm_name), '') <> ''
     and btrim(p_confirm_name) in (btrim(p_company.name_ar), btrim(coalesce(p_company.name_en, '')));
$$;

revoke execute on function public.company_confirm_name_matches(public.companies, text)
  from public, anon, authenticated, company_service;
grant execute on function public.company_confirm_name_matches(public.companies, text) to service_role;

-- يرفض حذف شركة غير موقوفة أو فيها سجلات عمل أو كُتب اسمها خطأ؛ والصف مقفل عند المستدعي.
--
-- Locks the company's electricity charges before counting, so a draft
-- finalized concurrently either commits first and is counted, or waits and
-- then finds its row gone.
create or replace function public.company_check_deletable(
  p_company public.companies,
  p_confirm_name text
)
returns void
language plpgsql
volatile
security invoker
set search_path = public
as $$
begin
  if p_company.status <> 'suspended' then
    raise exception 'COMPANY_NOT_SUSPENDED' using errcode = '55000';
  end if;
  perform 1 from public.electricity_charges where company_id = p_company.id for update;
  if exists (
    select 1 from jsonb_each_text(public.company_delete_blockers(p_company.id)) b
     where b.value::bigint > 0
  ) then
    raise exception 'COMPANY_NOT_EMPTY' using errcode = '55000';
  end if;
  if not public.company_confirm_name_matches(p_company, p_confirm_name) then
    raise exception 'CONFIRM_NAME_MISMATCH' using errcode = '22023';
  end if;
end;
$$;

revoke execute on function public.company_check_deletable(public.companies, text)
  from public, anon, authenticated, company_service;
grant execute on function public.company_check_deletable(public.companies, text) to service_role;

-- يعيد مدة عقد محاولة الحذف: لا يُلغى حذف قبل مرورها على آخر محاولة، ولا تكتمل محاولة بعدها.
--
-- 15 minutes. The server's storage cleanup stops issuing calls 10 minutes
-- after begin (`COMPANY_DELETION_CLEANUP_BUDGET_MS` in
-- `src/platform/companyDeletionLease.ts`, which a SQL test keeps below this
-- value); the rest is room for one storage call already in flight.
create or replace function public.company_deletion_attempt_lease()
returns interval
language sql
immutable
security invoker
set search_path = public
as $$
  select interval '15 minutes';
$$;

revoke execute on function public.company_deletion_attempt_lease()
  from public, anon, authenticated, company_service;
grant execute on function public.company_deletion_attempt_lease() to service_role;

------------------------------------------------------------
-- 3. Begin and cancel
------------------------------------------------------------

-- يبدأ حذف شركة أو يعيد محاولته: يفحص كل شروط الحذف تحت قفل الصف، ويضع علامة "الحذف جارٍ"، ويجدّد عقد المحاولة.
--
-- Idempotent: a company already marked is checked again, its marker and
-- audit trail are unchanged (no second `company.delete_started`), and only
-- the attempt lease is renewed, because a retry is a new attempt that will
-- remove files again.
create or replace function public.platform_begin_company_deletion(
  p_company_id uuid,
  p_confirm_name text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_before public.companies%rowtype;
  v_after public.companies%rowtype;
begin
  perform public.platform_require_actor(p_actor_id);

  select * into v_before from public.companies where id = p_company_id for update;
  if not found then
    raise exception 'COMPANY_NOT_FOUND' using errcode = 'P0002';
  end if;
  perform public.company_check_deletable(v_before, p_confirm_name);

  if v_before.deletion_started_at is not null then
    update public.companies
       set deletion_attempt_at = now()
     where id = p_company_id
    returning * into v_after;
    return jsonb_build_object(
      'company_id', v_after.id, 'deletion_started_at', v_after.deletion_started_at,
      'deletion_attempt_at', v_after.deletion_attempt_at
    );
  end if;

  update public.companies
     set deletion_started_at = now(),
         deletion_started_by = p_actor_id,
         deletion_attempt_at = now()
   where id = p_company_id
  returning * into v_after;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before, after)
  values (
    p_actor_id, p_company_id, 'company.delete_started', 'company', p_company_id::text,
    public.company_lifecycle_snapshot(v_before), public.company_lifecycle_snapshot(v_after)
  );

  return jsonb_build_object(
    'company_id', v_after.id, 'deletion_started_at', v_after.deletion_started_at,
    'deletion_attempt_at', v_after.deletion_attempt_at
  );
end;
$$;

revoke execute on function public.platform_begin_company_deletion(uuid, text, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_begin_company_deletion(uuid, text, uuid) to service_role;

-- يلغي حذف شركة بدأ ولم يكتمل: يمسح علامة "الحذف جارٍ" ويكتب `company.delete_cancelled`، ويرفض ما دامت محاولة قد تكون جارية.
--
-- A company that is not marked is returned as it is, with no audit row. The
-- company stays suspended; files already removed are not brought back. While
-- the latest attempt is inside its lease the cancel is refused with
-- `COMPANY_DELETION_BUSY`: that attempt may still be removing public files,
-- and clearing the marker would let the company be restored under it.
create or replace function public.platform_cancel_company_deletion(
  p_company_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_before public.companies%rowtype;
  v_after public.companies%rowtype;
begin
  perform public.platform_require_actor(p_actor_id);

  select * into v_before from public.companies where id = p_company_id for update;
  if not found then
    raise exception 'COMPANY_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_before.deletion_started_at is null then
    return jsonb_build_object('company_id', v_before.id, 'deletion_started_at', null);
  end if;
  if v_before.deletion_attempt_at > now() - public.company_deletion_attempt_lease() then
    raise exception 'COMPANY_DELETION_BUSY' using errcode = '55006';
  end if;

  update public.companies
     set deletion_started_at = null,
         deletion_started_by = null,
         deletion_attempt_at = null
   where id = p_company_id
  returning * into v_after;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before, after)
  values (
    p_actor_id, p_company_id, 'company.delete_cancelled', 'company', p_company_id::text,
    public.company_lifecycle_snapshot(v_before), public.company_lifecycle_snapshot(v_after)
  );

  return jsonb_build_object('company_id', v_after.id, 'deletion_started_at', null);
end;
$$;

revoke execute on function public.platform_cancel_company_deletion(uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_cancel_company_deletion(uuid, uuid) to service_role;

------------------------------------------------------------
-- 4. The single deletion path
------------------------------------------------------------

-- يحذف شركة بدأ حذفها، موقوفة وفارغة، نهائياً مع مستخدميها، ويحجز رابطها، ويكتب سجل التدقيق في المعاملة نفسها.
--
-- Tables are purged in passes: a delete refused by a foreign key from a table
-- not yet purged is retried in the next pass, and a pass that ends with rows
-- recreated by a trigger runs again. A pass without progress is an error, so
-- a new FK cycle fails loudly instead of leaving a half-deleted company.
--
-- `p_attempt_at` is the `deletion_attempt_at` this attempt's begin returned.
-- It is refused (`COMPANY_DELETION_ATTEMPT_EXPIRED`) when missing, newer than
-- the company's latest attempt, or older than the lease: past its lease a
-- cancel, a restore and new files may have happened after its cleanup. Inside
-- the lease no cancel can have run since its begin. A retry renews the lease
-- and redoes the cleanup.
--
-- Locks, in order: the company row; the slug, under the advisory key the
-- companies insert trigger also takes, so a new company cannot claim the slug
-- while this delete is uncommitted; then the company's electricity charges
-- (inside `company_check_deletable`).
create or replace function public.platform_delete_empty_company(
  p_company_id uuid,
  p_confirm_name text,
  p_actor_id uuid,
  p_attempt_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company public.companies%rowtype;
  v_users uuid[];
  v_remaining text[] := public.company_purge_tables();
  v_retry text[];
  v_table text;
  v_has_rows boolean;
  v_pass integer := 0;
begin
  perform public.platform_require_actor(p_actor_id);

  select * into v_company from public.companies where id = p_company_id for update;
  if not found then
    raise exception 'COMPANY_NOT_FOUND' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ijary.company_slug:' || v_company.slug, 0));
  if v_company.deletion_started_at is null then
    raise exception 'COMPANY_DELETION_NOT_STARTED' using errcode = '55000';
  end if;
  if p_attempt_at is null
     or p_attempt_at > v_company.deletion_attempt_at
     or p_attempt_at <= now() - public.company_deletion_attempt_lease()
  then
    raise exception 'COMPANY_DELETION_ATTEMPT_EXPIRED' using errcode = '55000';
  end if;
  perform public.company_check_deletable(v_company, p_confirm_name);

  select coalesce(array_agg(p.id), '{}') into v_users
    from public.profiles p
   where p.company_id = p_company_id
     and not exists (select 1 from public.platform_admins pa where pa.user_id = p.id);

  perform set_config('ijary.deleting_company', p_company_id::text, true);

  while cardinality(v_remaining) > 0 loop
    v_pass := v_pass + 1;
    v_retry := '{}';
    foreach v_table in array v_remaining loop
      begin
        execute format('delete from public.%I where company_id = $1', v_table) using p_company_id;
      exception when foreign_key_violation then
        v_retry := v_retry || v_table;
      end;
    end loop;
    if cardinality(v_retry) = cardinality(v_remaining) or v_pass > 50 then
      raise exception 'COMPANY_PURGE_STUCK: %', array_to_string(v_retry, ', ');
    end if;
    if cardinality(v_retry) = 0 then
      foreach v_table in array public.company_purge_tables() loop
        execute format('select exists (select 1 from public.%I where company_id = $1)', v_table)
          into v_has_rows using p_company_id;
        if v_has_rows then
          v_retry := v_retry || v_table;
        end if;
      end loop;
    end if;
    v_remaining := v_retry;
  end loop;

  perform set_config('ijary.deleting_company', '', true);

  update storage.objects set owner = null where owner = any(v_users);
  delete from auth.users where id = any(v_users);

  insert into public.reserved_slugs (slug) values (v_company.slug) on conflict do nothing;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before)
  values (
    p_actor_id, p_company_id, 'company.delete', 'company', p_company_id::text,
    jsonb_build_object(
      'id', v_company.id, 'slug', v_company.slug,
      'name_ar', v_company.name_ar, 'name_en', v_company.name_en,
      'deleted_users', cardinality(v_users)
    )
  );

  delete from public.companies where id = p_company_id;
end;
$$;

revoke execute on function public.platform_delete_empty_company(uuid, text, uuid, timestamptz)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_delete_empty_company(uuid, text, uuid, timestamptz) to service_role;

commit;
