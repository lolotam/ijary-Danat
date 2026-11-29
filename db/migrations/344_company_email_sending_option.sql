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
--   - The same holds for the `resend` / `smtp` rows of `provider_configs`:
--     `provider_configs_admin_all` admits any `settings.integrations` holder,
--     which would let staff without `users.update` point the company's mail
--     (and the reset codes it carries) at their own server, skipping D1. A
--     trigger refuses browser-role writes to those rows; the server saves them
--     through `save_company_email_settings` as `company_service`.
--   - The company Resend webhook accepts the previous signing key for a grace
--     window after a rotation. Every save copies the unchanged key into a new
--     secrets version, so the previous key cannot be found by walking versions;
--     the row records the version that held it and when the key actually
--     changed. The app decides "actually changed" by comparing decoded key
--     bytes (a `whsec_` prefix edit is not a rotation) and passes the result,
--     together with the company-wide revision it was computed against (the
--     option and both provider rows' `secrets_version`). The save refuses
--     (`EMAIL_SETTINGS_CONFLICT`) when the locked rows have moved past that
--     revision, so two concurrent saves of the same new key cannot both count
--     as a rotation and point the grace window at a copy of the new key, and
--     a form loaded before another admin's save (or switch of sender) cannot
--     overwrite it.
--
-- Rollback:
--   drop function if exists public.save_company_email_settings(text, text, jsonb, jsonb, uuid, boolean, jsonb);
--   drop function if exists public.reserve_platform_email_test(uuid, text, int);
--   drop function if exists public.reserve_company_email_test(uuid, text, text, int);
--   drop table if exists public.email_test_reservations;
--   drop trigger if exists provider_configs_guard_email_rows on public.provider_configs;
--   drop function if exists public.tg_provider_configs_guard_email_rows();
--   drop trigger if exists companies_guard_email_sending_option on public.companies;
--   drop function if exists public.tg_companies_guard_email_sending_option();
--   alter table public.companies drop column if exists email_sending_option;
--   alter table public.provider_configs
--     drop column if exists webhook_previous_secret_version,
--     drop column if exists webhook_secret_rotated_at;
--   (The backfill's `pg_temp.email_backfill_refused_host` is dropped
--   by the migration itself and needs no rollback step.)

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

-- Written only by `save_company_email_settings`, and only when the Resend
-- webhook signing key really changed: the secrets version that held the key
-- before it, and the moment of that change. Null until the first rotation.
alter table public.provider_configs
  add column if not exists webhook_previous_secret_version int,
  add column if not exists webhook_secret_rotated_at timestamptz;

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

/*
 * يمنع أدوار المتصفح من إنشاء أو تعديل أو حذف صفوف مزوّدي البريد (`resend` / `smtp`)
 * مباشرة؛ الحفظ يمرّ فقط عبر دالة الخادم التي تشترط `settings.integrations` و`users.update`.
 *
 * Reads the request role like `tg_companies_guard_email_sending_option`. The
 * email-primary trigger only cascades from an email row write, so it never
 * reaches here from a WhatsApp edit.
 */
create or replace function public.tg_provider_configs_guard_email_rows()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
  );
  v_provider text := case when tg_op = 'DELETE' then old.provider::text else new.provider::text end;
begin
  if coalesce(v_role, '') in ('anon', 'authenticated')
     and (v_provider in ('resend', 'smtp')
          or (tg_op = 'UPDATE' and old.provider::text in ('resend', 'smtp')))
  then
    raise exception 'EMAIL_OPTION_SERVER_ONLY: email provider settings are saved by the server'
      using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke execute on function public.tg_provider_configs_guard_email_rows() from public, anon;

drop trigger if exists provider_configs_guard_email_rows on public.provider_configs;
create trigger provider_configs_guard_email_rows
  before insert or update or delete on public.provider_configs
  for each row execute function public.tg_provider_configs_guard_email_rows();

------------------------------------------------------------
-- Backfill: keep companies that already send through their own provider
------------------------------------------------------------

-- A company whose enabled resend/smtp row is usable keeps sending through it;
-- the primary row wins, Resend on a tie. "Usable" is the resolver's rule
-- (`ownRowUsable` in `src/fns/emailSender.server.ts`): its own credential at
-- the current version, a nonblank From, and for SMTP a typed host and an
-- effective port the transport accepts. Rows still on env references
-- (`secrets_version = 0`) never qualified as a company's own sender, so those
-- companies stay on `platform`.
--
-- Blank: a value is blank exactly when JavaScript's `String.prototype.trim`
-- leaves nothing, which is what `configValue` tests. Postgres `btrim` only
-- strips spaces, so a tab-only host passed here and was refused at send time,
-- with no fallback to the platform sender. `blank.ws` lists every character
-- `trim` removes (ASCII whitespace, NBSP, the Unicode space separators, the
-- line and paragraph separators, BOM) for the regular expressions below.
--
-- Port: `parseSmtpPort` in `src/lib/providers/types.ts`, shared by the
-- resolver and the transport. A typed string port counts when, once trimmed,
-- it is digits with an optional `.0…` fraction; leading zeros are stripped.
-- A JSON number is read as the runtime reads it: PostgREST hands the jsonb
-- back as JSON text and `JSON.parse` turns it into a double, so the value is
-- rounded to float8 and counts when that double is a whole number
-- (587.00000000000001 is 587; 587.5 is not). The number is first bounded as
-- numeric to 1..99999, which never errors, so a value too large or too small
-- for float8 (a 400-digit port) is skipped before any float8 cast and cannot
-- abort the migration; outside that range no allowlisted port is possible. The
-- port is then compared to the transport's allowlist (`ALLOWED_SMTP_PORTS`
-- in `src/lib/providers/smtpPorts.ts`) as text. An absent port (a missing
-- key, JSON null or a blank string) falls back to 587, as the transport does; a port
-- of any other JSON type (boolean, object, array) is present but invalid, so
-- the row is never selected. A row whose port exists only as a nonblank `port_env`
-- is never selected: company sends drop every `*_env` key and SQL cannot read
-- the environment, so no port the transport would really use can be checked.
--
-- Host: a host the send-time guard refuses before any DNS lookup
-- (`isRefusedSmtpHost` in `src/lib/providers/smtpHostGuard.server.ts`) is
-- never selected, or the company would be moved off the platform sender onto
-- a server every send refuses. `pg_temp.email_backfill_refused_host` below
-- mirrors that rule. Names are left to the send-time DNS check.
/*
 * هل يرفض حارس SMTP هذا المضيف المكتوب قبل أي استعلام DNS؟
 *
 * Mirrors `isRefusedSmtpHost` and `isForbiddenSmtpAddress` in
 * `src/lib/providers/smtpHostGuard.server.ts`; keep both range lists equal.
 * A dotted quad without leading zeros (the shape Node's `isIP` accepts) is
 * refused when it is in a blocked IPv4 range. A host with a colon is refused
 * unless it is a valid IPv6 literal (an optional `%zone` is ignored, as the
 * guard does) in the allowed global range: no DNS name contains a colon.
 * Anything else is a name and returns false. The cast sits in an exception
 * block because a text that looks like IPv6 may still be invalid, and one bad
 * legacy row must not abort the migration; `pg_input_is_valid` would avoid
 * that, but it needs Postgres 16. The function lives in `pg_temp` and is
 * dropped right after the backfill, so it never outlives this session.
 */
create function pg_temp.email_backfill_refused_host(host text)
returns boolean
language plpgsql
immutable
as $$
declare
  octet constant text := '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
  address inet;
begin
  if host ~ ('^' || octet || '(\.' || octet || '){3}$') then
    address := host::inet;
    return address <<= any (array[
      '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
      '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16',
      '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3'
    ]::inet[]);
  end if;
  if position(':' in host) = 0 then
    return false;
  end if;
  if host !~ '^[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*(%[0-9A-Za-z.:-]+)?$' then
    return true;
  end if;
  begin
    address := split_part(host, '%', 1)::inet;
  exception when invalid_text_representation then
    return true;
  end;
  if family(address) <> 6 then
    return true;
  end if;
  -- Only global unicast is allowed, minus the ranges that reach IPv4.
  return not (address <<= '2000::/3'::inet)
      or address <<= any (array['2001::/23', '2001:db8::/32', '2002::/16']::inet[]);
end;
$$;

with blank as (
  -- `\x0b` is the vertical tab: an E'' string has no `\v` escape.
  select E' \t\n\x0b\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'::text as ws
),
own_row as (
  select pc.id,
         pc.company_id,
         pc.provider::text as provider,
         pc.is_primary,
         coalesce(pc.from_email, '') ~ ('[^' || b.ws || ']') as from_typed,
         jsonb_typeof(pc.config->'host') = 'string'
           and (pc.config->>'host') ~ ('[^' || b.ws || ']')
           and not pg_temp.email_backfill_refused_host(
             regexp_replace(pc.config->>'host', '^[' || b.ws || ']+|[' || b.ws || ']+$', '', 'g')
           ) as host_typed,
         -- Port digits as text with leading zeros stripped. A string is never
         -- cast; a number is bounded as numeric before its float8 cast (nested
         -- CASE, so the cast only runs on a bounded value). Absent means a
         -- missing key, JSON null or a blank string (587, or the port_env
         -- rule); a boolean, object or array is present but unreadable, so it
         -- is null like any other invalid port.
         regexp_replace(
           case
             when jsonb_typeof(pc.config->'port') = 'number'
               then case
                      when (pc.config->'port')::numeric between 1 and 99999
                        then case
                               when ((pc.config->'port')::numeric)::float8
                                    = trunc(((pc.config->'port')::numeric)::float8)
                                 then (((pc.config->'port')::numeric)::float8)::integer::text
                             end
                    end
             when jsonb_typeof(pc.config->'port') = 'string'
                  and (pc.config->>'port') ~ ('[^' || b.ws || ']')
               then substring(
                      pc.config->>'port'
                      from '^[' || b.ws || ']*([0-9]+)(?:\.0+)?[' || b.ws || ']*$'
                    )
             when jsonb_typeof(pc.config->'port') in ('boolean', 'object', 'array')
               then null
             when jsonb_typeof(pc.config->'port_env') = 'string'
                  and (pc.config->>'port_env') ~ ('[^' || b.ws || ']')
               then null
             else '587'
           end,
           '^0+(?=[0-9])', ''
         ) as smtp_port
    from public.provider_configs pc
   cross join blank b
   where pc.provider::text in ('resend', 'smtp')
     and pc.is_enabled
     and pc.secrets_version > 0
     and exists (
       select 1
         from public.company_secrets cs
        where cs.owner_kind = 'email'
          and cs.owner_id = pc.id
          and cs.version = pc.secrets_version
          and cs.name = case pc.provider::text when 'resend' then 'api_key' else 'password' end
     )
)
update public.companies c
   set email_sending_option = pick.provider
  from (
    select distinct on (o.company_id) o.company_id, o.provider
      from own_row o
     where o.from_typed
       and (
         o.provider <> 'smtp'
         or (o.host_typed and o.smtp_port in ('25', '465', '587', '2525'))
       )
     order by o.company_id, o.is_primary desc, (o.provider = 'resend') desc
  ) pick
 where pick.company_id = c.id
   and c.email_sending_option = 'platform';

drop function pg_temp.email_backfill_refused_host(text);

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
 *
 * p_webhook_rotated: the app's verdict that the supplied `webhook_secret`
 * holds different key bytes from the stored one. Only then are
 * `webhook_previous_secret_version` (the version being replaced) and
 * `webhook_secret_rotated_at` moved; a re-save or a re-spelling of the same
 * key leaves the running grace window untouched.
 *
 * p_expected_revision: `{ option, resend, smtp }`, the company-wide revision
 * the form was built from (`EmailSettingsRevision` in
 * `src/fns/emailSender.server.ts`): the saved option and each provider row's
 * `secrets_version`, null for a row that does not exist. The company row and
 * then both provider rows (resend before smtp, a fixed order) are locked
 * first; any difference means another save won the race, and the function
 * raises `EMAIL_SETTINGS_CONFLICT` and writes nothing, and the admin reloads.
 * The option is compared because a switch alone bumps no row version. Every
 * option sends it, `platform` included; null is refused the same way, so no
 * caller can skip the check.
 */
drop function if exists public.save_company_email_settings(text, text, jsonb, jsonb, uuid);
drop function if exists public.save_company_email_settings(text, text, jsonb, jsonb, uuid, boolean);
drop function if exists public.save_company_email_settings(text, text, jsonb, jsonb, uuid, boolean, int);
create or replace function public.save_company_email_settings(
  p_option text,
  p_from_email text,
  p_config jsonb,
  p_secrets jsonb,
  p_actor_id uuid,
  p_webhook_rotated boolean default false,
  p_expected_revision jsonb default null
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
  v_rotated boolean;
  v_resend_version int;
  v_smtp_version int;
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  if p_option not in ('platform', 'resend', 'smtp') then
    raise exception 'EMAIL_OPTION_INVALID' using errcode = '22023';
  end if;

  select email_sending_option into v_before
    from public.companies where id = v_company for update;

  perform 1
    from public.provider_configs
   where company_id = v_company and provider::text in ('resend', 'smtp')
   order by provider::text
     for update;

  select secrets_version into v_resend_version
    from public.provider_configs where company_id = v_company and provider::text = 'resend';
  select secrets_version into v_smtp_version
    from public.provider_configs where company_id = v_company and provider::text = 'smtp';
  -- Compared as text: a JSON null (no row) is SQL null on both sides, and a
  -- malformed revision is a mismatch rather than a cast error.
  if p_expected_revision is null
     or v_before is distinct from p_expected_revision ->> 'option'
     or v_resend_version::text is distinct from p_expected_revision ->> 'resend'
     or v_smtp_version::text is distinct from p_expected_revision ->> 'smtp' then
    raise exception 'EMAIL_SETTINGS_CONFLICT: the email settings changed since they were read'
      using errcode = '40001';
  end if;

  -- Own rows other than the chosen one stop sending; their secrets stay so a
  -- later switch back (and the webhook's previous-key check) still works.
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
    -- A rotation needs a stored key to rotate away from and a new one supplied.
    v_rotated := p_option = 'resend'
      and coalesce(p_webhook_rotated, false)
      and v_row.secrets_version > 0
      and exists (
        select 1 from jsonb_array_elements(coalesce(p_secrets, '[]'::jsonb)) e
         where e ->> 'name' = 'webhook_secret'
      );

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
           webhook_previous_secret_version = case
             when v_rotated then v_row.secrets_version else webhook_previous_secret_version end,
           webhook_secret_rotated_at = case
             when v_rotated then now() else webhook_secret_rotated_at end,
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

revoke execute on function public.save_company_email_settings(text, text, jsonb, jsonb, uuid, boolean, jsonb)
  from public, anon, authenticated;
grant execute on function public.save_company_email_settings(text, text, jsonb, jsonb, uuid, boolean, jsonb)
  to company_service;

------------------------------------------------------------
-- Test-send quota: reserve a slot atomically before contacting the provider
------------------------------------------------------------

-- A count followed by a post-send audit write lets a burst of concurrent
-- requests all pass the count. Each reservation takes a transaction-scoped
-- advisory lock keyed by its scope, counts the attempt rows of the last hour
-- and writes its own attempt row in the same transaction, so at most
-- `p_limit` sends start per hour. Refused attempts write nothing.

-- The company counter lives in its own table rather than in `audit_logs`:
-- `write_audit` is granted to `authenticated` with a caller-chosen action and
-- `audit_logs_insert_own` lets a signed-in user insert rows directly, so any
-- staff account could exhaust its company's quota by writing attempt rows.
-- Only `company_service` (the server) may insert here.
create table if not exists public.email_test_reservations (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  -- The admin who pressed "send test": the company_service JWT has no `sub`,
  -- so the server passes the actor explicitly. Deleting the user keeps the
  -- row (actor cleared): the hourly quota counts rows, and a cascade would
  -- hand the company back the attempts that user had spent.
  actor_id   uuid references auth.users(id) on delete set null,
  recipient  text not null,
  option     text not null check (option in ('platform', 'resend', 'smtp')),
  created_at timestamptz not null default now()
);

create index if not exists email_test_reservations_company_created_idx
  on public.email_test_reservations (company_id, created_at);
create index if not exists email_test_reservations_actor_idx
  on public.email_test_reservations (actor_id);

alter table public.email_test_reservations enable row level security;
alter table public.email_test_reservations force row level security;

revoke all on public.email_test_reservations
  from public, anon, authenticated, company_service, service_role;
grant select, insert on public.email_test_reservations to company_service;
grant all on public.email_test_reservations to service_role;

drop policy if exists email_test_reservations_select_company on public.email_test_reservations;
create policy email_test_reservations_select_company on public.email_test_reservations
  for select to authenticated, company_service
  using (company_id = (select public.current_company_id()));

drop policy if exists email_test_reservations_insert_company on public.email_test_reservations;
create policy email_test_reservations_insert_company on public.email_test_reservations
  for insert to company_service
  with check (company_id = (select public.current_company_id()));

drop policy if exists email_test_reservations_service_role_all on public.email_test_reservations;
create policy email_test_reservations_service_role_all on public.email_test_reservations
  for all to service_role
  using (true)
  with check (true);

/*
 * يحجز محاولة إرسال بريد اختبار للشركة الحالية باسم المشرف `p_actor_id` بحد
 * `p_limit` في الساعة، أو يرفع `EMAIL_TEST_RATE_LIMITED`.
 *
 * The actor must be a profile of the current company, so a reservation always
 * names a real staff member of the company it counts against.
 */
create or replace function public.reserve_company_email_test(
  p_actor_id uuid,
  p_to text,
  p_option text,
  p_limit int
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.current_company_id();
  v_count int;
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  if p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and company_id = v_company
  ) then
    raise exception 'EMAIL_TEST_ACTOR_REQUIRED' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('email_test:company:' || v_company::text));
  select count(*) into v_count
    from public.email_test_reservations
   where company_id = v_company
     and created_at >= now() - interval '1 hour';
  if v_count >= p_limit then
    raise exception 'EMAIL_TEST_RATE_LIMITED' using errcode = 'P0001';
  end if;
  insert into public.email_test_reservations (company_id, actor_id, recipient, option)
  values (v_company, p_actor_id, p_to, p_option);
  perform public.write_audit(
    'email_settings.test.attempt', 'company', v_company, null,
    jsonb_build_object('to', p_to, 'option', p_option, 'initiated_by', p_actor_id), 'success'
  );
end;
$$;

revoke execute on function public.reserve_company_email_test(uuid, text, text, int)
  from public, anon, authenticated;
grant execute on function public.reserve_company_email_test(uuid, text, text, int)
  to company_service;

/*
 * يحجز محاولة إرسال بريد اختبار من مُرسِل المنصة لمشرف المنصة بحد `p_limit` في الساعة،
 * أو يرفع `EMAIL_TEST_RATE_LIMITED`.
 */
create or replace function public.reserve_platform_email_test(p_actor_id uuid, p_to text, p_limit int)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_count int;
begin
  perform pg_advisory_xact_lock(hashtext('email_test:platform:' || p_actor_id::text));
  select count(*) into v_count
    from public.platform_audit_log
   where actor_id = p_actor_id
     and action = 'platform.email.test.attempt'
     -- `write_audit` also inserts here during a support session, with the
     -- company set and a caller-chosen action; only rows this function wrote
     -- (no company) count.
     and company_id is null
     and created_at >= now() - interval '1 hour';
  if v_count >= p_limit then
    raise exception 'EMAIL_TEST_RATE_LIMITED' using errcode = 'P0001';
  end if;
  insert into public.platform_audit_log (actor_id, action, entity, after)
  values (p_actor_id, 'platform.email.test.attempt', 'platform_email', jsonb_build_object('to', p_to));
end;
$$;

revoke execute on function public.reserve_platform_email_test(uuid, text, int) from public, anon, authenticated, company_service;
grant execute on function public.reserve_platform_email_test(uuid, text, int) to service_role;
