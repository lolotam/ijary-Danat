-- 344_company_email_sending_option.sql
--
-- يضيف اختيار طريقة إرسال البريد للشركة: بريد إيجاري (Resend المنصة)، أو
-- حساب Resend خاص بالشركة، أو خادم SMTP خاص بها. خيار واحد فقط فعّال.
--
-- Why:
--   - Until now the sender was inferred from whichever `provider_configs` row
--     happened to be enabled, and an own row could still point at the
--     platform's env secrets (`RESEND_API_KEY` / `SMTP_PASS`). An explicit
--     column makes the company's choice the source of truth, and the resolver
--     no longer falls back to platform credentials for an own option.
--   - IJARY's SMTP is never offered to companies (shared reputation, Gmail
--     volume limits); `platform` therefore means the platform Resend sender
--     only, enforced in `src/fns/emailSender.server.ts`.
--   - Only the server (`company_service`, via `saveCompanyEmailSettings`, which
--     checks `settings.integrations`) or the platform may change the column.
--     `companies_update_authenticated` admits any `company.update` holder and
--     RLS cannot limit columns, so a dedicated trigger refuses the browser
--     roles, the same way `tg_companies_guard_platform_columns` does for the
--     platform columns.
--
-- Rollback:
--   drop trigger if exists companies_guard_email_sending_option on public.companies;
--   drop function if exists public.tg_companies_guard_email_sending_option();
--   alter table public.companies drop column if exists email_sending_option;

alter table public.companies
  add column if not exists email_sending_option text not null default 'platform';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'companies_email_sending_option_check'
      and conrelid = 'public.companies'::regclass
  ) then
    alter table public.companies
      add constraint companies_email_sending_option_check
      check (email_sending_option in ('platform', 'resend', 'smtp'));
  end if;
end;
$$;

/*
 * يمنع أدوار المتصفح من تغيير طريقة إرسال البريد مباشرة؛ التغيير يمرّ فقط
 * عبر دالة الخادم التي تتحقق من صلاحية `settings.integrations`.
 *
 * Reads the request role the same way as
 * `tg_companies_guard_platform_columns` (role setting, then JWT claim), so a
 * definer function called by staff is held to the same rule.
 */
create or replace function public.tg_companies_guard_email_sending_option()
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
  if coalesce(v_role, '') in ('anon', 'authenticated')
     and new.email_sending_option is distinct from old.email_sending_option
  then
    raise exception 'EMAIL_OPTION_SERVER_ONLY: the email sending option is saved by the server'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.tg_companies_guard_email_sending_option() from public, anon;

drop trigger if exists companies_guard_email_sending_option on public.companies;
create trigger companies_guard_email_sending_option
  before update on public.companies
  for each row execute function public.tg_companies_guard_email_sending_option();

------------------------------------------------------------
-- Backfill: keep companies that already send through their own provider
------------------------------------------------------------

-- A company whose enabled resend/smtp row already holds its own encrypted
-- secret keeps sending through it; the primary row wins, Resend on a tie.
-- Rows still on env references (`secrets_version = 0`) never qualified as a
-- company's own sender, so those companies stay on `platform`.
update public.companies c
   set email_sending_option = pick.provider
  from (
    select distinct on (pc.company_id)
           pc.company_id, pc.provider::text as provider
      from public.provider_configs pc
     where pc.provider::text in ('resend', 'smtp')
       and pc.is_enabled
       and pc.secrets_version > 0
     order by pc.company_id, pc.is_primary desc, (pc.provider::text = 'resend') desc
  ) pick
 where pick.company_id = c.id
   and c.email_sending_option = 'platform';

------------------------------------------------------------
-- Atomic save of the company email settings
------------------------------------------------------------

/*
 * يحفظ طريقة إرسال البريد للشركة وبيانات مزوّدها في معاملة واحدة: الخيار،
 * وتفعيل صف المزوّد المختار وإيقاف الآخر، وإصدار أسرار جديد مع نسخ الأسرار
 * التي تُركت فارغة من الإصدار السابق، وسجل التدقيق.
 *
 * Why one function: the sender and the company webhook both read secrets at
 * exactly `provider_configs.secrets_version`, so a new version that holds only
 * the rotated key would orphan the unchanged webhook secret, and separate
 * PostgREST calls could expose an enabled row before its secrets exist.
 * Encryption stays in the app (`encryptSecret`); this function only stores
 * ciphertexts. `security invoker`: it runs as `company_service`, so RLS scopes
 * every read and write to the caller's company and the hoisted
 * `current_company_id()` is the only company it can touch.
 *
 * p_secrets: [{ name, ciphertext, iv, auth_tag, key_version, last4 }], bytea
 * fields as Postgres hex text (`\x…`), only for the secrets the user changed.
 */
create or replace function public.save_company_email_settings(
  p_option text,
  p_from_email text,
  p_config jsonb,
  p_secrets jsonb,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_before text;
  v_row public.provider_configs%rowtype;
  v_next int;
  v_secret jsonb;
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  if p_option not in ('platform', 'resend', 'smtp') then
    raise exception 'EMAIL_OPTION_INVALID' using errcode = '22023';
  end if;

  select email_sending_option into v_before
    from public.companies where id = v_company for update;

  -- Own rows other than the chosen one stop sending; their secrets stay so a
  -- later switch back (and the webhook's previous-version check) still works.
  update public.provider_configs
     set is_enabled = false, is_primary = false, updated_at = now()
   where company_id = v_company
     and provider::text in ('resend', 'smtp')
     and provider::text <> p_option;

  if p_option in ('resend', 'smtp') then
    insert into public.provider_configs (company_id, provider, is_enabled, config, from_email)
    values (v_company, p_option::public.notification_providers, false, '{}'::jsonb, p_from_email)
    on conflict (company_id, provider) do nothing;

    select * into v_row
      from public.provider_configs
     where company_id = v_company and provider::text = p_option
     for update;

    v_next := v_row.secrets_version + 1;

    -- Changed secrets at the new version.
    for v_secret in select * from jsonb_array_elements(coalesce(p_secrets, '[]'::jsonb)) loop
      insert into public.company_secrets
        (company_id, owner_kind, owner_id, name, ciphertext, iv, auth_tag, key_version, last4, version)
      values (
        v_company, 'email', v_row.id, v_secret ->> 'name',
        decode(substr(v_secret ->> 'ciphertext', 3), 'hex'),
        decode(substr(v_secret ->> 'iv', 3), 'hex'),
        decode(substr(v_secret ->> 'auth_tag', 3), 'hex'),
        (v_secret ->> 'key_version')::int,
        coalesce(v_secret ->> 'last4', ''),
        v_next
      );
    end loop;

    -- Unchanged secrets carried forward, so every name stays readable at the
    -- version the sender and the webhook will read.
    insert into public.company_secrets
      (company_id, owner_kind, owner_id, name, ciphertext, iv, auth_tag, key_version, last4, version)
    select s.company_id, s.owner_kind, s.owner_id, s.name, s.ciphertext, s.iv, s.auth_tag,
           s.key_version, s.last4, v_next
      from public.company_secrets s
     where s.company_id = v_company
       and s.owner_kind = 'email'
       and s.owner_id = v_row.id
       and s.version = v_row.secrets_version
       and v_row.secrets_version > 0
       and not exists (
         select 1 from public.company_secrets n
          where n.owner_kind = 'email' and n.owner_id = v_row.id
            and n.name = s.name and n.version = v_next
       );

    update public.provider_configs
       set is_enabled = true,
           is_primary = true,
           config = coalesce(p_config, '{}'::jsonb),
           from_email = p_from_email,
           secrets_version = v_next,
           updated_at = now()
     where id = v_row.id;
  end if;

  update public.companies set email_sending_option = p_option where id = v_company;

  perform public.write_audit(
    'email_settings.update', 'company', v_company,
    jsonb_build_object('option', v_before),
    jsonb_build_object(
      'option', p_option,
      'from_email', p_from_email,
      'changed_secrets', coalesce(
        (select jsonb_agg(e ->> 'name') from jsonb_array_elements(coalesce(p_secrets, '[]'::jsonb)) e),
        '[]'::jsonb)
    ),
    'success', null, p_actor_id
  );

  return jsonb_build_object('option', p_option, 'secrets_version', coalesce(v_next, 0));
end;
$$;

revoke execute on function public.save_company_email_settings(text, text, jsonb, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.save_company_email_settings(text, text, jsonb, jsonb, uuid)
  to company_service;
