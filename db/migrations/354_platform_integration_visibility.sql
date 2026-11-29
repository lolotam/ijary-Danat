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
--     from this table so companies on the platform sender are unaffected;
--     companies on their own Resend/SMTP pause and resume with the same config,
--     with no silent fallback to the platform sender.
--   - `notifications.skip_reason` is extended with `'integration_hidden'` so
--     paused email/WhatsApp notifications skip cleanly and resume back to
--     `queued` within the 72-hour drain window when the integration is shown.
--   - `platform_gateway_launch.live_allowed` (migration 324) remains separate
--     as the sandbox->live launch gate (SC-012).
--
-- Rollback:
--   alter table public.notifications drop constraint if exists notifications_skip_reason_check;
--   alter table public.notifications add constraint notifications_skip_reason_check
--     check (skip_reason in ('limit_reached', 'module_disabled', 'company_suspended'));
--   drop trigger if exists provider_configs_refuse_hidden_integration on public.provider_configs;
--   drop function if exists public.provider_configs_refuse_hidden_integration();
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

-- يحدّث حالة إظهار تكامل محدّد ويسجّل سطر تدقيق المنصة في المعاملة نفسها،
-- ويعيد الإشعارات المتوقفة مؤقتاً (`integration_hidden`) ضمن نافذة التصريف (72 ساعة) إلى `queued` عند إعادة الإظهار.
--
-- Executable by `service_role` only. A no-op (same `visible` value) writes
-- neither a table update nor an audit row. Unknown keys raise
-- `INTEGRATION_UNKNOWN`. When a key flips from hidden to visible, eligible
-- `skipped` (`skip_reason = 'integration_hidden'`) notifications inside the
-- 72-hour drain window are moved back to `queued` in the same transaction and
-- the count is recorded in `after.resumed_notifications`.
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
  v_resumed_count integer := 0;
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

  if not v_before.visible and _visible then
    update public.notifications n
       set state = 'queued',
           skip_reason = null,
           failure_reason = null
     where n.state = 'skipped'
       and n.skip_reason = 'integration_hidden'
       and coalesce(n.scheduled_at, n.created_at) >= now() - interval '72 hours'
       and (
         (_key in ('email_resend', 'email_smtp')
           and n.channel in ('email', 'both')
           and exists (
             select 1
               from public.companies c
              where c.id = n.company_id
                and c.email_sending_option = case _key
                  when 'email_resend' then 'resend'
                  when 'email_smtp' then 'smtp'
                end
           )
           and (
             n.channel = 'email'
             or not exists (
               select 1
                 from public.provider_configs pc
                 join public.platform_integrations pi
                   on pi.key = case pc.provider::text
                     when 'evolution_api' then 'whatsapp_evolution'
                     when 'whatsapp_cloud_api' then 'whatsapp_cloud_api'
                     when 'twilio' then 'twilio'
                     when 'postora' then 'postora'
                   end
                where pc.company_id = n.company_id
                  and pc.is_enabled
                  and not pi.visible
             )
           ))
         or (_key in ('whatsapp_evolution', 'whatsapp_cloud_api', 'twilio', 'postora')
             and n.channel in ('whatsapp', 'both')
             and (
               n.channel = 'whatsapp'
               or not exists (
                 select 1
                   from public.companies c
                   join public.platform_integrations pi
                     on pi.key = case c.email_sending_option
                       when 'resend' then 'email_resend'
                       when 'smtp' then 'email_smtp'
                     end
                  where c.id = n.company_id
                    and not pi.visible
               )
             ))
       );
    get diagnostics v_resumed_count = row_count;
  end if;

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
    jsonb_build_object(
      'key', _key,
      'visible', v_after.visible,
      'resumed_notifications', v_resumed_count
    )
  );

  return v_after;
end;
$$;

revoke all on function public.platform_set_integration_visibility(text, boolean, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_set_integration_visibility(text, boolean, uuid)
  to service_role;

commit;

------------------------------------------------------------
-- 4. Server-side guard on provider_configs for hidden integrations
------------------------------------------------------------

begin;

-- يرفض إدخال أو تعديل إعدادات مزوّد إشعارات مخفي على مستوى المنصة من جهة الشركة،
-- مع السماح بتعطيله فقط (`is_enabled = false` دون تغيير الإعدادات أو حقول المرسل)
-- والسماح لـ `service_role` بالكتابة لأغراض المنصة والبذور.
create or replace function public.provider_configs_refuse_hidden_integration()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
  );
  v_key text;
begin
  if coalesce(v_role, '') in ('', 'service_role', 'postgres', 'supabase_admin') then
    return new;
  end if;

  if tg_op = 'UPDATE'
     and new.is_enabled = false
     and new.provider is not distinct from old.provider
     and new.config is not distinct from old.config
     and new.from_email is not distinct from old.from_email
     and new.from_whatsapp is not distinct from old.from_whatsapp
     and new.is_primary is not distinct from old.is_primary
     and new.secrets_version is not distinct from old.secrets_version
  then
    return new;
  end if;

  v_key := case new.provider::text
    when 'smtp' then 'email_smtp'
    when 'resend' then 'email_resend'
    when 'evolution_api' then 'whatsapp_evolution'
    when 'whatsapp_cloud_api' then 'whatsapp_cloud_api'
    when 'twilio' then 'twilio'
    when 'postora' then 'postora'
    else null
  end;

  if not public.integration_visible(v_key) then
    raise exception 'INTEGRATION_HIDDEN' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function public.provider_configs_refuse_hidden_integration()
  from public, anon, authenticated, company_service;

drop trigger if exists provider_configs_refuse_hidden_integration on public.provider_configs;
create trigger provider_configs_refuse_hidden_integration
  before insert or update on public.provider_configs
  for each row execute function public.provider_configs_refuse_hidden_integration();

commit;

------------------------------------------------------------
-- 5. Allow 'integration_hidden' in notifications.skip_reason
------------------------------------------------------------

alter table public.notifications
  drop constraint if exists notifications_skip_reason_check;

alter table public.notifications
  add constraint notifications_skip_reason_check
  check (
    skip_reason in (
      'limit_reached',
      'module_disabled',
      'company_suspended',
      'integration_hidden'
    )
  );
