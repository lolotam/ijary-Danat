-- 351_password_write_guard.sql
--
-- حارس كتابة كلمة المرور على `auth.users`: يرفض أي تغيير لـ `encrypted_password` ليس له
-- تصريح كتابة حيّ صادر لمحاولة تملك الحجز (D7)، ويستهلك التصريح في العبارة نفسها.
--
-- ROLLOUT ORDER (read before applying):
--   1. Apply 345-350 while the previous release runs.
--   2. Stop every web and worker instance, then stop the GoTrue container and
--      keep it stopped, so Kong has no Auth upstream and no GoTrue password
--      update can start. Check `pg_stat_activity` shows no open
--      `supabase_auth_admin` work, so no GoTrue password update is in flight.
--   3. Apply this migration.
--   4. Start GoTrue, then start the new web AND worker bundle, which calls
--      `issue_password_write_permit` / `issue_platform_password_write_permit`
--      right before every GoTrue password write.
--   An old instance writes passwords without a permit, so it must never run
--   with this trigger; the new bundle must never run without it, or a late
--   GoTrue write could overwrite a newer reset. See `deploy/ijary/README.md`.
--
-- Depends on 345 (`password_reset_inflight`), 349
-- (`platform_password_reset_inflight`) and 350 (the late permit).
--
-- Why:
--   - A timed-out client does not stop GoTrue committing, and every lease
--     expires. So the database itself refuses a password change that has no
--     live permit, and consumes the permit in the same statement. A late write
--     after its permit expired, or after its attempt was released or turned
--     into the ambiguous hold, fails inside GoTrue (which answers 5xx) and
--     leaves the password unchanged.
--   - One reservation per GoTrue user across company and platform (348/349),
--     so at most one row can hold a permit; the guard consumes that owning
--     row's permit only.
--   - The row is locked first and expiry is judged on `clock_timestamp()`
--     after the lock: an update that waited behind another transaction
--     holding the row cannot pass on a permit that expired while it waited.
--   - Residual case, documented in 350 and spec D7: GoTrue carries no attempt
--     id, so a write delayed past its own permit can land on a newer
--     attempt's live permit.
--   - After a definitive GoTrue rejection the caller revokes its permit
--     (`revoke_password_write_permit` / `revoke_platform_password_write_permit`)
--     before reopening any credential. The revoke locks the same row the guard
--     locks, so it waits for a write still in flight, and once it commits no
--     later write can spend the permit. A permit found spent means another
--     write changed the password with it: the caller treats the outcome as
--     ambiguous (hold, session sweep) and reopens nothing. The same revoke
--     runs when the permit RPC itself failed, whose answer may have been lost
--     with the permit still live.
--   - The purge list of migration 346 (D9) does not know the four tables this
--     branch adds (344, 345), and 346 is already released, so this migration
--     redefines `company_purge_tables()` with the same signature, attributes
--     and body plus those four names. Rolling this migration back restores
--     346's list, keeping every added name whose table still exists.
--
-- Rollback (in a maintenance window, see `deploy/ijary/README.md`):
--   stop the web and worker instances, stop GoTrue and keep it stopped until
--   `pg_stat_activity` shows no open `supabase_auth_admin` work, then:
--   drop trigger if exists guard_password_write on auth.users;
--   drop function if exists public.revoke_platform_password_write_permit(uuid, uuid);
--   drop function if exists public.revoke_password_write_permit(uuid, uuid, uuid);
--   drop function if exists public.guard_password_write();
--   restore public.company_purge_tables() to the list of migration 346, keeping
--   every added name whose table still exists; a name leaves the list only when
--   the rollback of its own migration drops the table (344 for
--   email_test_reservations, 345 for password_reset_codes,
--   password_reset_events and password_reset_inflight). Dropping
--   email_test_reservations from the list re-blocks company deletion: it has
--   no cascade;
--   then start GoTrue again and the previous release.

------------------------------------------------------------
-- 1. Password write guard (D7)
------------------------------------------------------------

/*
 * حارس كتابة كلمة المرور على `auth.users`: لا يسمح بتغيير `encrypted_password` إلا إذا
 * كان للمستخدم تصريح كتابة حيّ في صف الحجز الذي يملكه (شركة أو منصة)، ويستهلكه.
 *
 * Security definer because GoTrue writes as `supabase_auth_admin`, which has no
 * rights on the reservation tables; the owner bypasses RLS (a SQL test checks
 * it), and the fixed search_path keeps the lookup from being redirected. It
 * reads no company context: user ids are global, and only a reservation the
 * app took under the user lock can hold a permit. `for update` then
 * `clock_timestamp()` is deliberate: `now()` is the transaction start, and a
 * row lock can be waited on for longer than the permit lives.
 */
create or replace function public.guard_password_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_permit timestamptz;
  v_reserved timestamptz;
begin
  select i.owner_id, i.write_permit_until, i.reserved_until into v_owner, v_permit, v_reserved
    from public.password_reset_inflight i
   where i.user_id = new.id and i.write_permit_until is not null
   for update;
  -- An expired company permit (a caller that died) falls through: the one
  -- live reservation of the user may be the platform one.
  if found and v_permit > clock_timestamp() and v_reserved > clock_timestamp() then
    update public.password_reset_inflight i
       set write_permit_until = null, write_permit_spent_at = clock_timestamp()
     where i.user_id = new.id and i.owner_id = v_owner;
    return new;
  end if;

  select i.owner_id, i.write_permit_until, i.reserved_until into v_owner, v_permit, v_reserved
    from public.platform_password_reset_inflight i
   where i.user_id = new.id and i.write_permit_until is not null
   for update;
  if found and v_permit > clock_timestamp() and v_reserved > clock_timestamp() then
    update public.platform_password_reset_inflight i
       set write_permit_until = null, write_permit_spent_at = clock_timestamp()
     where i.user_id = new.id and i.owner_id = v_owner;
    return new;
  end if;
  raise exception 'PASSWORD_WRITE_NOT_PERMITTED' using errcode = '42501';
end;
$$;

drop trigger if exists guard_password_write on auth.users;
create trigger guard_password_write
  before update on auth.users
  for each row
  when (old.encrypted_password is distinct from new.encrypted_password)
  execute function public.guard_password_write();

revoke execute on function public.guard_password_write()
  from public, anon, authenticated, company_service, service_role;

/*
 * يلغي تصريح كتابة محاولة الشركة بعد رفض قاطع من GoTrue، ويعيد true إن كان التصريح لم
 * يُصرف بعد (فيجوز إعادة فتح بيانات الاستعادة)، وfalse إن صُرف أو لم يعد الحجز لها.
 *
 * Locks the reservation row the guard locks, so a password write still in
 * flight commits (or fails) first and its spend is seen. Clearing the permit
 * in the same statement means no later write can spend it after the
 * credential reopens. False is fail closed: the caller reopens nothing and
 * handles the outcome as ambiguous.
 */
create or replace function public.revoke_password_write_permit(
  p_user_id uuid,
  p_attempt_id uuid,
  p_company_id uuid default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.password_reset_scope_company(p_company_id);
  v_spent timestamptz;
begin
  if v_company is null then
    return false;
  end if;
  perform public.lock_password_reset_user(p_user_id);
  select i.write_permit_spent_at into v_spent
    from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id
     and i.owner_id = p_attempt_id and i.reserved_until > clock_timestamp()
   for update;
  if not found then
    return false;
  end if;
  update public.password_reset_inflight i set write_permit_until = null
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return v_spent is null;
end;
$$;

/*
 * يلغي تصريح كتابة محاولة مشرف المنصة بعد رفض قاطع من GoTrue، بنفس قواعد الشركة.
 */
create or replace function public.revoke_platform_password_write_permit(
  p_user_id uuid,
  p_attempt_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_spent timestamptz;
begin
  perform public.lock_password_reset_user(p_user_id);
  select i.write_permit_spent_at into v_spent
    from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id
     and i.reserved_until > clock_timestamp()
   for update;
  if not found then
    return false;
  end if;
  update public.platform_password_reset_inflight i set write_permit_until = null
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return v_spent is null;
end;
$$;

revoke execute on function public.revoke_password_write_permit(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.revoke_password_write_permit(uuid, uuid, uuid)
  to company_service, service_role;
revoke execute on function public.revoke_platform_password_write_permit(uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.revoke_platform_password_write_permit(uuid, uuid)
  to service_role;

------------------------------------------------------------
-- 2. Purge list completed (D9)
------------------------------------------------------------

/*
 * يعيد قائمة الجداول التي تُحذف صفوفها عند حذف الشركة؛ `platform_audit_log` محفوظ دائماً.
 *
 * 351 runs after 346; redefining here keeps the purge list complete without
 * editing a released migration.
 *
 * The four tables this branch adds (344, 345) are company-scoped, so they are
 * purged with the rest: `email_test_reservations` has no cascade on
 * `companies` and would otherwise block the delete, and the password reset
 * tables hold the company's reset history.
 */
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
    'email_signatures', 'email_test_reservations', 'email_webhook_events',
    'employee_documents', 'employees',
    'evolution_connections', 'expense_categories', 'expenses', 'failed_login_attempts',
    'gateway_connections', 'generated_reports', 'gmail_connections', 'gmail_messages',
    'impersonation_sessions', 'import_batches', 'insurance_payments', 'invoice_items',
    'invoice_years', 'invoices', 'job_requests', 'landing_carousel_slides', 'landing_media',
    'landing_page_sections', 'landing_page_settings', 'leasing_inquiries',
    'maintenance_requests', 'meter_readings', 'mfa_recovery_codes', 'notification_templates',
    'notifications', 'option_list_items', 'option_lists', 'partial_payments',
    'password_reset_codes', 'password_reset_events', 'password_reset_inflight',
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
