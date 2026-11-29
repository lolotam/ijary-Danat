-- 346_company_archive_delete.sql
--
-- يضيف أرشفة الشركة (إيقاف + إخفاء قابل للاستعادة) وأساس الحذف النهائي للشركة
-- الفارغة: علامة "الحذف جارٍ"، وقائمة الجداول المحذوفة، وعدّاد ما يمنع الحذف.
-- دوال بدء الحذف وإلغائه وتنفيذه في migration 347.
--
-- Why:
--   - Archive is suspension plus `archived_at`; the check constraint keeps an
--     archived company suspended, so archiving never leaves a live company
--     hidden from the platform list.
--   - `archived_at` / `archived_by` and the deletion marker
--     (`deletion_started_at` / `deletion_started_by`) join the platform-only
--     columns guarded by `tg_companies_guard_platform_columns`: staff cannot
--     un-archive their own company or clear its marker through PostgREST.
--   - The deletion marker exists because storage sits outside the database
--     transaction: public files are removed between "begin" and "delete"
--     (migration 347). While it is set the company cannot become active again
--     (check constraint, so even a plain status update is refused), and
--     archive and restore refuse with `COMPANY_DELETION_IN_PROGRESS`; only
--     cancel or the delete itself ends it.
--   - `deletion_attempt_at` is the token of the open deletion attempt
--     (migration 347): set by begin and by each retry, cleared when the
--     server ends the attempt or with the marker. It can only be set while
--     the marker is (check constraint), so cancel can tell an attempt that
--     may still be removing files from one that has ended.
--   - While the marker is set, the columns the typed-name check reads (`id`,
--     `slug`, `name_ar`, `name_en`) cannot change for any role, the platform
--     included (`COMPANY_DELETION_IN_PROGRESS`): a rename after begin would
--     make the final delete refuse the very name that started it, after
--     public files were already removed.
--   - Archive and restore run as `platform_archive_company` /
--     `platform_restore_company`: the row is locked, changed and its
--     `company.archive` / `company.restore` audit row written in one
--     transaction, so access never changes without its audit entry.
--   - A name or contact edit runs as `platform_update_company`: the version
--     check, the edit and its `company.update` audit row are one transaction,
--     so a failed audit leaves the row and its version as they were.
--   - Hard delete is allowed only for a suspended company with no business
--     records. "Payments" covers payments, partial payments, deposits,
--     insurance payments and refunds; concession invoices, payment requests,
--     expenses and salaries count on their own keys; finalized electricity
--     charges count as invoices; renter documents and renter messages count
--     as renter history. Money history is never erased.
--   - No role gets DELETE on `companies` (CLAUDE.md rule 4). The only path is
--     the security definer function of migration 347, executable by
--     `service_role` alone.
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
--   - Every platform function here refuses an actor that is not an active
--     `platform_admins` row (`PLATFORM_ACTOR_REQUIRED`).
--   - Each security definer function is created and revoked inside one
--     explicit transaction: a new function is executable by PUBLIC until the
--     revoke, so the two commit together. psql runs with ON_ERROR_STOP=1, so a
--     failure inside the block exits before `commit` and nothing is kept.
--
-- Rollback (roll back migration 347 first):
--   drop function if exists public.platform_update_company(uuid, timestamptz, jsonb, uuid);
--   drop function if exists public.company_details_snapshot(public.companies);
--   drop function if exists public.platform_restore_company(uuid, uuid);
--   drop function if exists public.platform_archive_company(uuid, text, uuid);
--   drop function if exists public.company_lifecycle_snapshot(public.companies);
--   drop function if exists public.platform_require_actor(uuid);
--   drop function if exists public.company_delete_blockers(uuid);
--   drop function if exists public.company_purge_tables();
--   restore tg_company_subscriptions_immutable from migration 322, then
--   drop function if exists public.is_deleting_company(uuid);
--   restore tg_companies_guard_platform_columns from migration 256;
--   alter table public.companies drop constraint if exists companies_deletion_attempt_requires_marker;
--   alter table public.companies drop constraint if exists companies_deletion_requires_suspended;
--   alter table public.companies drop column if exists deletion_attempt_at, drop column if exists deletion_started_by, drop column if exists deletion_started_at;
--   alter table public.companies drop constraint if exists companies_archived_requires_suspended;
--   alter table public.companies drop column if exists archived_by, drop column if exists archived_at;
--   (re-create the platform_audit_log FKs only if no deleted company ids remain in it)

------------------------------------------------------------
-- 1. Archive and deletion-marker columns
------------------------------------------------------------

alter table public.companies
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references auth.users(id) on delete set null,
  add column if not exists deletion_started_at timestamptz,
  add column if not exists deletion_started_by uuid references auth.users(id) on delete set null,
  add column if not exists deletion_attempt_at timestamptz;

alter table public.companies drop constraint if exists companies_archived_requires_suspended;
alter table public.companies
  add constraint companies_archived_requires_suspended
  check (archived_at is null or status = 'suspended');

alter table public.companies drop constraint if exists companies_deletion_requires_suspended;
alter table public.companies
  add constraint companies_deletion_requires_suspended
  check (deletion_started_at is null or status = 'suspended');

alter table public.companies drop constraint if exists companies_deletion_attempt_requires_marker;
alter table public.companies
  add constraint companies_deletion_attempt_requires_marker
  check (deletion_attempt_at is null or deletion_started_at is not null);

-- يرفض أي تعديل من أدوار API على أعمدة المنصة، ويمنع أي دور من تغيير اسم شركة أو رابطها بعد بدء حذفها.
--
-- Allow-list, not deny-list: any API role (anon, authenticated,
-- company_service, or one added later) is refused; only the platform and
-- migrations pass. The identity lock holds for every role, the platform
-- included: the final delete compares the typed name with `name_ar` /
-- `name_en` again, after public files are gone, so those columns (and `id`
-- and `slug`, which locate the company and its files) must stay as begin saw
-- them until the deletion is cancelled or done.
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
  if coalesce(v_role, '') not in ('', 'service_role', 'postgres', 'supabase_admin')
     and (new.id is distinct from old.id
          or new.slug is distinct from old.slug
          or new.status is distinct from old.status
          or new.suspended_at is distinct from old.suspended_at
          or new.suspended_reason is distinct from old.suspended_reason
          or new.suspended_by is distinct from old.suspended_by
          or new.archived_at is distinct from old.archived_at
          or new.archived_by is distinct from old.archived_by
          or new.deletion_started_at is distinct from old.deletion_started_at
          or new.deletion_started_by is distinct from old.deletion_started_by
          or new.deletion_attempt_at is distinct from old.deletion_attempt_at)
  then
    raise exception 'PLATFORM_COLUMNS_READ_ONLY: id, slug, suspension, archive and deletion are set by the platform'
      using errcode = '42501';
  end if;
  if (old.deletion_started_at is not null or new.deletion_started_at is not null)
     and (new.id is distinct from old.id
          or new.slug is distinct from old.slug
          or new.name_ar is distinct from old.name_ar
          or new.name_en is distinct from old.name_en)
  then
    raise exception 'COMPANY_DELETION_IN_PROGRESS: the company name and link are locked while its deletion runs'
      using errcode = '55000';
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

-- يعدّ سجلات العمل التي تمنع حذف الشركة: العقود والفواتير وكل سجل مالي، ومستندات المستأجرين ورسائلهم.
--
-- Every kind has its own key, so the screen shows every count it blocks on
-- and none hides inside another (a concession invoice also points at an
-- invoice; counting it under "invoices" would show two for one).
--
-- Audit of every purged table that holds money or renter history, and why it
-- is or is not counted here:
--   - counted: contracts, invoices, finalized electricity_charges, payments,
--     partial_payments, deposits, insurance_payments, refunds,
--     concession_invoices, payment_requests (`tenant_id` is required but
--     renters are not counted, and `resulting_payment_id` is nullable),
--     expenses, salaries, tenant_documents and tenant_messages (renter
--     history: each needs only a renter).
--   - covered by a counted row through a NOT NULL FK: invoice_items
--     (invoice_id -> invoices), payment_allocations (payment_id -> payments),
--     receipts (payment_id -> payments), concessions, contract_units,
--     contract_extra_charges, contract_operational_events, contract_closeouts,
--     commercial_brand_contracts, whatsapp_contact_contracts (contract_id ->
--     contracts), contract_closeout_deductions and
--     contract_closeout_invoice_actions (closeout_id -> contract_closeouts).
--   - not counted: tenants and user_tenants (the spec deletes a company's
--     renter accounts with it; a renter with no lease, invoice, payment,
--     document or message carries no history), draft electricity_charges,
--     electricity_meters and meter_readings (readings become money only as a
--     finalized charge), maintenance_requests (property operations, no renter
--     link), notifications, whatsapp_*, gmail_messages and email/webhook event
--     logs (delivery logs), audit_logs (staff activity; every company has it).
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
    'concession_invoices',
      (select count(*) from public.concession_invoices where company_id = p_company_id),
    'payments',
      (select count(*) from public.payments where company_id = p_company_id)
      + (select count(*) from public.partial_payments where company_id = p_company_id)
      + (select count(*) from public.deposits where company_id = p_company_id)
      + (select count(*) from public.insurance_payments where company_id = p_company_id)
      + (select count(*) from public.refunds where company_id = p_company_id),
    'payment_requests',
      (select count(*) from public.payment_requests where company_id = p_company_id),
    'expenses', (select count(*) from public.expenses where company_id = p_company_id),
    'salaries', (select count(*) from public.salaries where company_id = p_company_id),
    'renter_history',
      (select count(*) from public.tenant_documents where company_id = p_company_id)
      + (select count(*) from public.tenant_messages where company_id = p_company_id)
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
-- 7. Archive and restore, each atomic with its audit row
------------------------------------------------------------

-- Each definer function commits with its revoke, or not at all.
begin;

-- يبني لقطة حالة الشركة كما تُكتب في سجل تدقيق الأرشفة والاستعادة وبدء الحذف وإلغائه.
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
    'archived_at', p_company.archived_at,
    'deletion_started_at', p_company.deletion_started_at
  );
$$;

revoke execute on function public.company_lifecycle_snapshot(public.companies)
  from public, anon, authenticated, company_service;
grant execute on function public.company_lifecycle_snapshot(public.companies) to service_role;

-- يؤرشف شركة: يوقفها بسبب إلزامي ويخفيها من القائمة، ويكتب سجل `company.archive` في المعاملة نفسها.
--
-- The suspension columns are written as a suspension writes them, because
-- archive is a suspension. An already archived company is returned as it is,
-- with no audit row: no decision was taken. A company whose deletion has
-- started is refused: archiving it would hide a half-deleted company.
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
  if v_before.deletion_started_at is not null then
    raise exception 'COMPANY_DELETION_IN_PROGRESS' using errcode = '55000';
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
-- that is not archived is returned as it is, with no audit row. A company
-- whose deletion has started is refused: some of its public files may be gone
-- already, so it must be cancelled first, deliberately.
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
  if v_before.deletion_started_at is not null then
    raise exception 'COMPANY_DELETION_IN_PROGRESS' using errcode = '55000';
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
-- 8. Company details update, atomic with its audit row
------------------------------------------------------------

-- Each definer function commits with its revoke, or not at all.
begin;

-- يبني لقطة اسم الشركة وبيانات الاتصال بها كما تُكتب في سجل تدقيق `company.update`.
create or replace function public.company_details_snapshot(p_company public.companies)
returns jsonb
language sql
immutable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'name_ar', p_company.name_ar, 'name_en', p_company.name_en, 'status', p_company.status,
    'email', p_company.email, 'phone', p_company.phone, 'whatsapp', p_company.whatsapp,
    'address_ar', p_company.address_ar, 'address_en', p_company.address_en
  );
$$;

revoke execute on function public.company_details_snapshot(public.companies)
  from public, anon, authenticated, company_service;
grant execute on function public.company_details_snapshot(public.companies) to service_role;

-- يحدّث اسم الشركة وبيانات الاتصال بها بشرط نسخة الصف، ويكتب سجل `company.update` في المعاملة نفسها.
--
-- The locked row's `updated_at` must equal the version the form was loaded
-- from (`set_updated_at` moves it on every update): of two saves on one
-- version only the first lands, the other gets `COMPANY_UPDATE_CONFLICT`. A
-- failed audit insert takes the edit with it, so the save can be retried.
-- The patch holds only edited keys (JSON null is written); others are
-- refused. An empty patch still checks the version, then returns the row
-- with no audit row. The rename lock of `tg_companies_guard_platform_columns`
-- applies.
create or replace function public.platform_update_company(
  p_company_id uuid,
  p_expected_updated_at timestamptz,
  p_patch jsonb,
  p_actor_id uuid
)
returns public.companies
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_before public.companies%rowtype;
  v_after public.companies%rowtype;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  perform public.platform_require_actor(p_actor_id);
  if jsonb_typeof(v_patch) <> 'object' or exists (
    select 1 from jsonb_object_keys(v_patch) as k(key)
     where k.key not in ('name_ar', 'name_en', 'email', 'phone', 'whatsapp', 'address_ar', 'address_en')
  ) then
    raise exception 'COMPANY_PATCH_INVALID' using errcode = '22023';
  end if;

  select * into v_before from public.companies where id = p_company_id for update;
  if not found then
    raise exception 'COMPANY_NOT_FOUND' using errcode = 'P0002';
  end if;
  if p_expected_updated_at is null or v_before.updated_at <> p_expected_updated_at then
    raise exception 'COMPANY_UPDATE_CONFLICT' using errcode = '55000';
  end if;
  if v_patch = '{}'::jsonb then
    return v_before;
  end if;

  update public.companies
     set name_ar = case when v_patch ? 'name_ar' then v_patch ->> 'name_ar' else name_ar end,
         name_en = case when v_patch ? 'name_en' then v_patch ->> 'name_en' else name_en end,
         email = case when v_patch ? 'email' then v_patch ->> 'email' else email end,
         phone = case when v_patch ? 'phone' then v_patch ->> 'phone' else phone end,
         whatsapp = case when v_patch ? 'whatsapp' then v_patch ->> 'whatsapp' else whatsapp end,
         address_ar = case when v_patch ? 'address_ar' then v_patch ->> 'address_ar' else address_ar end,
         address_en = case when v_patch ? 'address_en' then v_patch ->> 'address_en' else address_en end
   where id = p_company_id
  returning * into v_after;

  insert into public.platform_audit_log (actor_id, company_id, action, entity, entity_id, before, after)
  values (
    p_actor_id, p_company_id, 'company.update', 'company', p_company_id::text,
    public.company_details_snapshot(v_before), public.company_details_snapshot(v_after)
  );

  return v_after;
end;
$$;

revoke execute on function public.platform_update_company(uuid, timestamptz, jsonb, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_update_company(uuid, timestamptz, jsonb, uuid) to service_role;

commit;
