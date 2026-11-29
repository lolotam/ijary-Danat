-- 354_platform_integration_visibility.sql
--
-- ينشئ جدول `platform_integrations` ودوال قراءة وتحديث حالة إظهار/إخفاء التكاملات
-- على مستوى المنصة بالكامل لكل حسابات الشركات.
--
-- Creates `public.platform_integrations` as the single platform-wide show/hide
-- switch for every company integration:
--   - Hidden integrations disappear from every company UI and are refused or
--     skipped on server-side configuration, sending, and inbound webhook paths.
--   - Existing companies' config rows (`provider_configs`, `company_secrets`,
--     `gateway_connections`, `whatsapp_connections`, `gmail_connections`, and
--     `companies.email_sending_option`) are NEVER modified or deleted when an
--     integration is hidden; behaviour pauses and resumes with the same config
--     when the super admin shows the integration again.
--   - Platform default email (`email_sending_option = 'platform'`) is excluded
--     from this table because every company relies on it as the fallback.
--   - `platform_gateway_launch.live_allowed` (migration 324) remains separate
--     as the sandbox->live launch gate (SC-012).
--
-- Rollback:
--   drop function if exists public.platform_set_integration_visibility(text, boolean, uuid);
--   drop function if exists public.integration_visibility();
--   drop function if exists public.integration_visible(text);
--   drop trigger if exists set_updated_at on public.platform_integrations;
--   drop table if exists public.platform_integrations;

------------------------------------------------------------
-- 1. platform_integrations table, RLS, and seed
------------------------------------------------------------

create table if not exists public.platform_integrations (
  key text primary key check (
    key in (
      'gmail',
      'myfatoorah',
      'tap',
      'upayments',
      'whatsapp_evolution',
      'whatsapp_cloud_api',
      'twilio',
      'postora',
      'email_resend',
      'email_smtp'
    )
  ),
  visible boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

drop trigger if exists set_updated_at on public.platform_integrations;
create trigger set_updated_at
  before update on public.platform_integrations
  for each row execute function public.tg_set_updated_at();

alter table public.platform_integrations enable row level security;
alter table public.platform_integrations force row level security;

revoke all on public.platform_integrations from public, anon, authenticated, company_service;
grant all on public.platform_integrations to service_role;

drop policy if exists platform_integrations_service_role_all on public.platform_integrations;
create policy platform_integrations_service_role_all
  on public.platform_integrations
  for all
  to service_role
  using (true)
  with check (true);

insert into public.platform_integrations (key, visible)
values
  ('gmail', true),
  ('myfatoorah', true),
  ('tap', true),
  ('upayments', true),
  ('whatsapp_evolution', true),
  ('whatsapp_cloud_api', true),
  ('twilio', true),
  ('postora', true),
  ('email_resend', true),
  ('email_smtp', true)
on conflict (key) do nothing;

------------------------------------------------------------
-- 2. Visibility read helpers (security definer, fail closed)
------------------------------------------------------------

begin;

-- يتحقق من ظهور تكامل محدّد للشركات؛ أي مفتاح غير معروف يعيد false (إغلاق آمن).
create or replace function public.integration_visible(_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select pi.visible from public.platform_integrations pi where pi.key = _key),
    false
  );
$$;

revoke all on function public.integration_visible(text) from public, anon;
grant execute on function public.integration_visible(text) to authenticated, company_service, service_role;

-- يسرد حالة إظهار جميع التكاملات المسجّلة في المنصة.
create or replace function public.integration_visibility()
returns table(key text, visible boolean)
language sql
stable
security definer
set search_path = public
as $$
  select pi.key, pi.visible
    from public.platform_integrations pi
   order by pi.key;
$$;

revoke all on function public.integration_visibility() from public, anon;
grant execute on function public.integration_visibility() to authenticated, company_service, service_role;

commit;

------------------------------------------------------------
-- 3. Super admin visibility setter + atomic audit log
------------------------------------------------------------

begin;

-- يحدّث حالة إظهار تكامل محدّد ويسجّل سطر تدقيق المنصة في المعاملة نفسها.
--
-- Executable by `service_role` only. A no-op (same `visible` value) writes
-- neither a table update nor an audit row. Unknown keys raise
-- `INTEGRATION_UNKNOWN`.
create or replace function public.platform_set_integration_visibility(
  _key text,
  _visible boolean,
  _actor uuid
)
returns public.platform_integrations
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_before public.platform_integrations%rowtype;
  v_after public.platform_integrations%rowtype;
begin
  select *
    into v_before
    from public.platform_integrations
   where key = _key
     for update;

  if not found then
    raise exception 'INTEGRATION_UNKNOWN' using errcode = '22023';
  end if;

  if v_before.visible = _visible then
    return v_before;
  end if;

  update public.platform_integrations
     set visible = _visible,
         updated_by = _actor
   where key = _key
  returning * into v_after;

  insert into public.platform_audit_log (
    actor_id,
    company_id,
    action,
    entity,
    entity_id,
    before,
    after
  )
  values (
    _actor,
    null,
    'integration.visibility.update',
    'integration',
    _key,
    jsonb_build_object('key', _key, 'visible', v_before.visible),
    jsonb_build_object('key', _key, 'visible', v_after.visible)
  );

  return v_after;
end;
$$;

revoke all on function public.platform_set_integration_visibility(text, boolean, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_set_integration_visibility(text, boolean, uuid)
  to service_role;

commit;
