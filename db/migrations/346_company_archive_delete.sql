-- 346_company_archive_delete.sql
--
-- يضيف أرشفة الشركة (إيقاف + إخفاء قابل للاستعادة) والحذف النهائي للشركة
-- الفارغة فقط عبر دالة منصّة واحدة مدقَّقة: `platform_delete_empty_company`.
--
-- Why:
--   - Archive is suspension plus `archived_at`; the check constraint keeps an
--     archived company suspended, so archiving never leaves a live company
--     hidden from the platform list.
--   - `archived_at` / `archived_by` join the platform-only columns guarded by
--     `tg_companies_guard_platform_columns`: staff cannot un-archive their own
--     company through PostgREST.
--   - Archive and restore run as `platform_archive_company` /
--     `platform_restore_company`: the row is locked, changed and its
--     `company.archive` / `company.restore` audit row written in one
--     transaction, so access never changes without its audit entry.
--   - Hard delete is allowed only for a suspended company with no business
--     records. "Payments" covers payments, partial payments, deposits,
--     insurance payments and refunds; expenses and salaries count on their own
--     keys; finalized electricity charges count as invoices. Money history is
--     never erased.
--   - No role gets DELETE on `companies` (CLAUDE.md rule 4). The only path is
--     this security definer function, executable by `service_role` alone.
--   - D9: the purge uses an explicit list (`company_purge_tables()`); a SQL
--     structure test fails when a new `company_id` table is neither purged nor
--     retained. `platform_audit_log` is retained forever.
--   - Both `platform_audit_log` FKs (`company_id` -> companies, `actor_id` ->
--     auth.users) are dropped: their `on delete set null` is an UPDATE, which
--     the immutability trigger refuses, so either FK would block every delete.
--     The ids stay as plain values in the permanent record.
--   - D8: with the blockers empty, the only BEFORE DELETE guard that can fire
--     is the `company_subscriptions` immutability trigger. Inventory of every
--     DELETE trigger on company tables: the electricity, meter-reading,
--     deposit, partial-payment, invoice, concession and contract triggers act
--     only on rows the blockers already require to be absent; draft
--     electricity charges delete normally. The subscription guard yields only
--     when the transaction-local setting `ijary.deleting_company` names the
--     row's company and the request role is not an API role, so a company
--     session cannot use the bypass.
--   - D10: user ids are captured before the purge (platform admins excluded),
--     and the `company.delete` audit row is written in the same transaction.
--     Every platform function here refuses an actor that is not an active
--     `platform_admins` row (`PLATFORM_ACTOR_REQUIRED`).
--   - Concurrency: the delete locks the company's electricity charges before
--     counting blockers (a concurrent draft finalization commits first and
--     blocks, or waits and finds its row gone), and takes a per-slug advisory
--     lock that the companies insert trigger (redefined here from 254, logic
--     unchanged) also takes, so a retired slug cannot be claimed while the
--     reservation is uncommitted.
--   - Each security definer function is created and revoked inside one
--     explicit transaction: a new function is executable by PUBLIC until the
--     revoke, so the two commit together. psql runs with ON_ERROR_STOP=1, so a
--     failure inside the block exits before `commit` and nothing is kept.
--   - `storage.objects.owner` references auth.users with no action, so the
--     owner is cleared for the deleted users first. Files are removed by the
--     server: public buckets before this function runs (a failure aborts the
--     delete), private buckets best-effort after commit.
--
-- Rollback:
--   restore tg_guard_company_slug from migration 254;
--   drop function if exists public.platform_restore_company(uuid, uuid);
--   drop function if exists public.platform_archive_company(uuid, text, uuid);
--   drop function if exists public.company_lifecycle_snapshot(public.companies);
--   drop function if exists public.platform_delete_empty_company(uuid, text, uuid);
--   drop function if exists public.platform_require_actor(uuid);
--   drop function if exists public.company_delete_blockers(uuid);
--   drop function if exists public.company_purge_tables();
--   restore tg_company_subscriptions_immutable from migration 322, then
--   drop function if exists public.is_deleting_company(uuid);
--   alter table public.companies drop constraint if exists companies_archived_requires_suspended;
--   alter table public.companies drop column if exists archived_by, drop column if exists archived_at;
--   (re-create the platform_audit_log FKs only if no deleted company ids remain in it)

------------------------------------------------------------
-- 1. Archive columns
------------------------------------------------------------

alter table public.companies
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references auth.users(id) on delete set null;

alter table public.companies drop constraint if exists companies_archived_requires_suspended;
alter table public.companies
  add constraint companies_archived_requires_suspended
  check (archived_at is null or status = 'suspended');

create or replace function public.tg_companies_guard_platform_columns()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
  );
begin
  -- Allow-list, not deny-list: any API role (anon, authenticated, company_service,
  -- or one added later) is refused; only the platform and migrations pass.
  if coalesce(v_role, '') not in ('', 'service_role', 'postgres', 'supabase_admin')
     and (new.id is distinct from old.id
          or new.slug is distinct from old.slug
          or new.status is distinct from old.status
          or new.suspended_at is distinct from old.suspended_at
          or new.suspended_reason is distinct from old.suspended_reason
          or new.suspended_by is distinct from old.suspended_by
          or new.archived_at is distinct from old.archived_at
          or new.archived_by is distinct from old.archived_by)
  then
    raise exception 'PLATFORM_COLUMNS_READ_ONLY: id, slug, suspension and archive are set by the platform'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

------------------------------------------------------------
-- 2. Retained audit history outlives the company and its users
------------------------------------------------------------

alter table public.platform_audit_log drop constraint if exists platform_audit_log_company_id_fkey;
alter table public.platform_audit_log drop constraint if exists platform_audit_log_actor_id_fkey;

------------------------------------------------------------
-- 3. Scoped bypass for the subscription immutability guard (D8)
------------------------------------------------------------

-- هل المعاملة الحالية تحذف هذه الشركة عبر دالة الحذف المنصّية، ومن دور ليس دور API؟
create or replace function public.is_deleting_company(_company_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select _company_id is not null
     and current_setting('ijary.deleting_company', true) = _company_id::text
     and coalesce(
           nullif(nullif(current_setting('role', true), 'none'), ''),
           nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', ''),
           ''
         ) not in ('anon', 'authenticated', 'company_service');
$$;

revoke execute on function public.is_deleting_company(uuid) from public, anon;

create or replace function public.tg_company_subscriptions_immutable()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if tg_op = 'DELETE' and public.is_deleting_company(old.company_id) then
    return old;
  end if;
  raise exception 'COMPANY_SUBSCRIPTION_IMMUTABLE: company_subscriptions rows cannot be %ed',
    lower(tg_op)
    using errcode = '42501';
end;
$$;

------------------------------------------------------------
-- 4. Purge list (D9)
------------------------------------------------------------

-- يعيد قائمة الجداول التي تُحذف صفوفها عند حذف الشركة؛ `platform_audit_log` محفوظ دائماً.
create or replace function public.company_purge_tables()
returns text[]
language sql
immutable
security invoker
set search_path = public
as $$
  select array[
    'audit_logs', 'backups', 'building_categories', 'buildings', 'card_visibility',
    'commercial_brand_contracts', 'commercial_brands', 'company_counters', 'company_domains',
    'company_limits', 'company_modules', 'company_secrets', 'company_storage_usage',
    'company_subscriptions', 'company_usage_monthly', 'concession_invoices', 'concessions',
    'contact_inquiries', 'contract_closeout_deductions', 'contract_closeout_invoice_actions',
    'contract_closeouts', 'contract_extra_charges', 'contract_operational_events',
    'contract_units', 'contracts', 'cron_jobs', 'custom_role_permissions', 'custom_roles',
    'deposits', 'electricity_charges', 'electricity_meters', 'electricity_tariffs',
    'email_signatures', 'email_webhook_events', 'employee_documents', 'employees',
    'evolution_connections', 'expense_categories', 'expenses', 'failed_login_attempts',
    'gateway_connections', 'generated_reports', 'gmail_connections', 'gmail_messages',
    'impersonation_sessions', 'import_batches', 'insurance_payments', 'invoice_items',
    'invoice_years', 'invoices', 'job_requests', 'landing_carousel_slides', 'landing_media',
    'landing_page_sections', 'landing_page_settings', 'leasing_inquiries',
    'maintenance_requests', 'meter_readings', 'mfa_recovery_codes', 'notification_templates',
    'notifications', 'option_list_items', 'option_lists', 'partial_payments',
    'password_reset_tokens', 'payment_allocations', 'payment_requests', 'payments',
    'profiles', 'properties', 'provider_configs', 'receipts', 'refunds', 'report_schedules',
    'role_permissions', 'salaries', 'tenant_documents', 'tenant_messages', 'tenants', 'units',
    'user_custom_roles', 'user_notices', 'user_roles', 'user_tenants', 'webhook_events',
    'whatsapp_chats', 'whatsapp_connections', 'whatsapp_contact_contracts',
    'whatsapp_contacts', 'whatsapp_messages'
  ]::text[];
$$;

revoke execute on function public.company_purge_tables() from public, anon, authenticated;
grant execute on function public.company_purge_tables() to service_role;


------------------------------------------------------------
-- 5. Delete blockers
------------------------------------------------------------

-- يعدّ سجلات العمل التي تمنع حذف الشركة: العقود والفواتير وكل سجل مالي، ومنها المصروفات والرواتب.
--
-- Expenses and salaries are money history too, so each has its own key: the
-- screen shows every count it blocks on, and none hides inside another.
create or replace function public.company_delete_blockers(p_company_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'contracts', (select count(*) from public.contracts where company_id = p_company_id),
    'invoices',
      (select count(*) from public.invoices where company_id = p_company_id)
      + (select count(*) from public.electricity_charges
          where company_id = p_company_id and status <> 'draft'),
    'payments',
      (select count(*) from public.payments where company_id = p_company_id)
      + (select count(*) from public.partial_payments where company_id = p_company_id)
      + (select count(*) from public.deposits where company_id = p_company_id)
      + (select count(*) from public.insurance_payments where company_id = p_company_id)
      + (select count(*) from public.refunds where company_id = p_company_id),
    'expenses', (select count(*) from public.expenses where company_id = p_company_id),
    'salaries', (select count(*) from public.salaries where company_id = p_company_id)
  );
$$;

revoke execute on function public.company_delete_blockers(uuid) from public, anon, authenticated;
grant execute on function public.company_delete_blockers(uuid) to service_role;

------------------------------------------------------------
-- 6. Platform actor check
------------------------------------------------------------

-- يرفض عملية المنصة ما لم يكن منفّذها مشرف منصة نشطاً، فلا يُكتب في سجل التدقيق فاعل مجهول.
--
-- Same row and flag `is_platform_admin()` relies on. The second factor is not
-- re-checked here: the caller is `service_role`, reached only after the
-- server's platform guard accepted that admin's aal2 session.
create or replace function public.platform_require_actor(p_actor_id uuid)
returns void
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_actor_id is null
     or not exists (
       select 1 from public.platform_admins pa where pa.user_id = p_actor_id and pa.is_active
     )
  then
    raise exception 'PLATFORM_ACTOR_REQUIRED' using errcode = '42501';
  end if;
end;
$$;

revoke execute on function public.platform_require_actor(uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_require_actor(uuid) to service_role;

------------------------------------------------------------
-- 7. The single deletion path
------------------------------------------------------------

-- Created and locked down in one transaction: a new function is executable by
-- PUBLIC from the moment it exists, so its revoke commits with it or not at all.
begin;

-- يحذف شركة موقوفة وفارغة نهائياً مع مستخدميها، ويحجز رابطها، ويكتب سجل التدقيق في المعاملة نفسها.
--
-- Tables are purged in passes: a delete refused by a foreign key from a table
-- not yet purged is retried in the next pass, and a pass that ends with rows
-- recreated by a trigger runs again. A pass without progress is an error, so
-- a new FK cycle fails loudly instead of leaving a half-deleted company.
--
-- Locks, in order: the company row; the slug, under the advisory key the
-- companies insert trigger also takes, so a new company cannot claim the slug
-- while this delete is uncommitted; then the company's electricity charges,
-- so a draft finalized concurrently either commits first and blocks the
-- delete, or waits and then finds its row gone.
create or replace function public.platform_delete_empty_company(
  p_company_id uuid,
  p_confirm_name text,
  p_actor_id uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company public.companies%rowtype;
  v_blockers jsonb;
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
  if v_company.status <> 'suspended' then
    raise exception 'COMPANY_NOT_SUSPENDED' using errcode = '55000';
  end if;

  perform 1 from public.electricity_charges where company_id = p_company_id for update;
  v_blockers := public.company_delete_blockers(p_company_id);
  if exists (select 1 from jsonb_each_text(v_blockers) b where b.value::bigint > 0) then
    raise exception 'COMPANY_NOT_EMPTY' using errcode = '55000';
  end if;
  if coalesce(btrim(p_confirm_name), '') = ''
     or btrim(p_confirm_name) not in (btrim(v_company.name_ar), btrim(coalesce(v_company.name_en, '')))
  then
    raise exception 'CONFIRM_NAME_MISMATCH' using errcode = '22023';
  end if;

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

revoke execute on function public.platform_delete_empty_company(uuid, text, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_delete_empty_company(uuid, text, uuid) to service_role;

commit;

------------------------------------------------------------
-- 8. Archive and restore, each atomic with its audit row
------------------------------------------------------------

-- Same reason as section 7: each definer function commits with its revoke.
begin;

-- يبني لقطة حالة الشركة كما تُكتب في سجل تدقيق الأرشفة والاستعادة.
create or replace function public.company_lifecycle_snapshot(p_company public.companies)
returns jsonb
language sql
immutable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'status', p_company.status,
    'suspended_reason', p_company.suspended_reason,
    'archived_at', p_company.archived_at
  );
$$;

revoke execute on function public.company_lifecycle_snapshot(public.companies)
  from public, anon, authenticated, company_service;
grant execute on function public.company_lifecycle_snapshot(public.companies) to service_role;

-- يؤرشف شركة: يوقفها بسبب إلزامي ويخفيها من القائمة، ويكتب سجل `company.archive` في المعاملة نفسها.
--
-- The suspension columns are written as a suspension writes them, because
-- archive is a suspension. An already archived company is returned as it is,
-- with no audit row: no decision was taken.
create or replace function public.platform_archive_company(
  p_company_id uuid,
  p_reason text,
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
  v_reason text := btrim(coalesce(p_reason, ''));
  v_now timestamptz := now();
begin
  perform public.platform_require_actor(p_actor_id);
  if v_reason = '' or char_length(v_reason) > 500 then
    raise exception 'ARCHIVE_REASON_INVALID' using errcode = '22023';
  end if;

  select * into v_before from public.companies where id = p_company_id for update;
  if not found then
    raise exception 'COMPANY_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_before.archived_at is not null then
    return jsonb_build_object(
      'company_id', v_before.id, 'status', v_before.status, 'archived_at', v_before.archived_at
    );
  end if;

  update public.companies
     set status = 'suspended',
         suspended_at = v_now,
         suspended_reason = v_reason,
         suspended_by = p_actor_id,
         archived_at = v_now,
         archived_by = p_actor_id
   where id = p_company_id
  returning * into v_after;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before, after)
  values (
    p_actor_id, p_company_id, 'company.archive', 'company', p_company_id::text,
    public.company_lifecycle_snapshot(v_before), public.company_lifecycle_snapshot(v_after)
  );

  return jsonb_build_object(
    'company_id', v_after.id, 'status', v_after.status, 'archived_at', v_after.archived_at
  );
end;
$$;

revoke execute on function public.platform_archive_company(uuid, text, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_archive_company(uuid, text, uuid) to service_role;

-- يستعيد شركة مؤرشفة ويعيد تفعيلها، ويكتب سجل `company.restore` في المعاملة نفسها.
--
-- The suspension columns are cleared as a reactivation clears them. A company
-- that is not archived is returned as it is, with no audit row.
create or replace function public.platform_restore_company(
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
  if v_before.archived_at is null then
    return jsonb_build_object(
      'company_id', v_before.id, 'status', v_before.status, 'archived_at', null
    );
  end if;

  update public.companies
     set status = 'active',
         suspended_at = null,
         suspended_reason = null,
         suspended_by = null,
         archived_at = null,
         archived_by = null
   where id = p_company_id
  returning * into v_after;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before, after)
  values (
    p_actor_id, p_company_id, 'company.restore', 'company', p_company_id::text,
    public.company_lifecycle_snapshot(v_before), public.company_lifecycle_snapshot(v_after)
  );

  return jsonb_build_object(
    'company_id', v_after.id, 'status', v_after.status, 'archived_at', null
  );
end;
$$;

revoke execute on function public.platform_restore_company(uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_restore_company(uuid, uuid) to service_role;

commit;

------------------------------------------------------------
-- 9. Slug reservation and company creation share one lock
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
