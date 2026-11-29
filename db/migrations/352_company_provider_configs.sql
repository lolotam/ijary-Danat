-- 352_company_provider_configs.sql
-- Gives every company its own notification provider rows.
--
-- Migration 273 made provider_configs per company, but only the first company
-- kept the rows that migrations 07, 32, 134 and 178 seeded; seed_company_defaults
-- (317) never created them for a new company. A company created on the
-- platform therefore had no evolution_api row, and its WhatsApp history sync
-- failed with "The evolution_api provider row is missing".
--
-- This migration adds seed_company_provider_configs, calls it from
-- seed_company_defaults, and backfills every existing company. Rows a company
-- already has are left untouched. Idempotent.

/**
 * ينشئ صفوف مزوّدي الإشعارات الستة للشركة معطّلة، دون لمس أي صف موجود.
 *
 * The configs hold only environment variable names, never a secret. Resend is
 * the primary email row, as migration 225 made it for the first company, only
 * when the company has no primary email row yet: the partial unique index
 * provider_configs_one_primary_email allows one, and ON CONFLICT on
 * (company_id, provider) would not catch a clash on that index.
 */
create or replace function public.seed_company_provider_configs(_company_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if _company_id is null then
    raise exception 'COMPANY_REQUIRED: seed_company_provider_configs needs a company id';
  end if;

  insert into public.provider_configs (company_id, provider, is_enabled, is_primary, config)
  select _company_id,
         p.provider::public.notification_providers,
         false,
         p.provider = 'resend'
           and not exists (
             select 1 from public.provider_configs pc
              where pc.company_id = _company_id and pc.is_primary
           ),
         p.config
    from (values
            ('smtp', '{"host_env":"SMTP_HOST","port_env":"SMTP_PORT","user_env":"SMTP_USER","secret_env":"SMTP_PASS"}'::jsonb),
            ('resend', '{"secret_env":"RESEND_API_KEY"}'::jsonb),
            ('whatsapp_cloud_api', '{"secret_env":"WHATSAPP_ACCESS_TOKEN","phone_number_id_env":"WHATSAPP_PHONE_NUMBER_ID","waba_id_env":"WHATSAPP_WABA_ID"}'::jsonb),
            ('twilio', '{"account_sid_env":"TWILIO_ACCOUNT_SID","secret_env":"TWILIO_AUTH_TOKEN","from_whatsapp_env":"TWILIO_WHATSAPP_FROM"}'::jsonb),
            ('postora', '{"api_base":"https://api.postora.cloud/functions/v1/partner-api","api_key_env":"POSTORA_API_KEY","webhook_secret_env":"POSTORA_WEBHOOK_SECRET"}'::jsonb),
            ('evolution_api', '{"api_base":"http://evolution:8080","api_key_env":"EVOLUTION_API_KEY"}'::jsonb)
         ) as p(provider, config)
  on conflict (company_id, provider) do nothing;
end;
$$;

revoke execute on function public.seed_company_provider_configs(uuid) from public, anon, authenticated, company_service;
grant execute on function public.seed_company_provider_configs(uuid) to service_role;

/**
 * يهبّئ شركة جديدة بالأدوار والقوالب والقوائم وسير العمل وصفوف المزوّدين والأقسام والحدود الافتراضية.
 *
 * The rows are copied from `platform.default_rows`, so a company starts from
 * the platform's own defaults and then owns its copy: editing a template in
 * one company never reaches another. Sections and limits come from
 * data-model.md's defaults and are filled only when their tables exist — they
 * arrive in their own migrations, and a company created before them gets them
 * when they land.
 */
create or replace function public.seed_company_defaults(_company_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if _company_id is null then
    raise exception 'COMPANY_REQUIRED: seed_company_defaults needs a company id';
  end if;

  if not exists (select 1 from public.companies where id = _company_id) then
    raise exception 'COMPANY_NOT_FOUND: %', _company_id;
  end if;

  insert into public.role_permissions
  select (jsonb_populate_record(null::public.role_permissions,
           d.payload || jsonb_build_object(
             'id', gen_random_uuid(),
             'company_id', _company_id,
             'created_at', now()
           )
         )).*
    from platform.default_rows d
   where d.kind = 'role_permission'
  on conflict do nothing;

  insert into public.notification_templates
  select (jsonb_populate_record(null::public.notification_templates,
           d.payload || jsonb_build_object(
             'id', gen_random_uuid(),
             'company_id', _company_id,
             'created_at', now(),
             'updated_at', now()
           )
         )).*
    from platform.default_rows d
   where d.kind = 'notification_template'
  on conflict do nothing;

  insert into public.option_lists
  select (jsonb_populate_record(null::public.option_lists,
           d.payload || jsonb_build_object(
             'id', gen_random_uuid(),
             'company_id', _company_id,
             'created_at', now(),
             'updated_at', now()
           )
         )).*
    from platform.default_rows d
   where d.kind = 'option_list'
  on conflict do nothing;

  insert into public.option_list_items
  select (jsonb_populate_record(null::public.option_list_items,
           d.payload || jsonb_build_object(
             'id', gen_random_uuid(),
             'company_id', _company_id,
             'list_id', ol.id,
             'created_at', now(),
             'updated_at', now()
           )
         )).*
    from platform.default_rows d
    join public.option_lists ol
      on ol.company_id = _company_id
     and ol.code = d.parent_key
   where d.kind = 'option_list_item'
  on conflict do nothing;

  insert into public.cron_jobs
  select (jsonb_populate_record(null::public.cron_jobs,
           d.payload || jsonb_build_object(
             'id', gen_random_uuid(),
             'company_id', _company_id,
             'created_at', now(),
             'updated_at', now()
           )
         )).*
    from platform.default_rows d
   where d.kind = 'workflow'
  on conflict do nothing;

  -- One disabled row per notification provider, as migrations 07, 32, 134
  -- and 178 seeded them for the first company. Without the rows the company
  -- cannot turn a provider on, and the WhatsApp QR history sync, avatar sync
  -- and disconnect alert all stop at "The evolution_api provider row is
  -- missing" (2026-11-29, company danat-future).
  perform public.seed_company_provider_configs(_company_id);

  -- Every section on except the landing page and maintenance (spec.md).
  if to_regclass('public.company_modules') is not null then
    insert into public.company_modules (company_id, module_key, enabled)
    select _company_id, m.module_key, m.enabled
      from (values
              ('invoices', true),
              ('tenants', true),
              ('properties', true),
              ('units', true),
              ('contracts', true),
              ('payments', true),
              ('deposits', true),
              ('expenses', true),
              ('electricity', true),
              ('maintenance', false),
              ('employees', true),
              ('inbox', true),
              ('reports', true),
              ('audit', true),
              ('online_payments', true),
              ('whatsapp', true),
              ('landing_page', false)
            ) as m(module_key, enabled)
    on conflict do nothing;
  end if;

  -- No limit means unlimited (data-model.md).
  if to_regclass('public.company_limits') is not null then
    insert into public.company_limits (company_id)
    values (_company_id)
    on conflict do nothing;
  end if;
end;
$$;

revoke execute on function public.seed_company_defaults(uuid) from public, anon, authenticated, company_service;
grant execute on function public.seed_company_defaults(uuid) to service_role;

-- Backfill: every company that exists now, including the ones created before
-- this migration.
do $$
declare
  v_company uuid;
begin
  for v_company in select id from public.companies loop
    perform public.seed_company_provider_configs(v_company);
  end loop;
end $$;
