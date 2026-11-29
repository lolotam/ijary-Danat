-- 345_password_reset_codes.sql
--
-- يضيف جداول استعادة كلمة المرور برمز من 6 أرقام لموظفي الشركة والمستأجرين:
-- جدول طلبات الرموز، وسجلاً إلحاقياً للأحداث تُحسب منه حدود المعدل، وجدول حجز
-- «استعادة قيد التنفيذ» لكل مستخدم، ودالة حجز خانة حد المعدل ذرّياً.
--
-- The recovery feature is split by responsibility across ordered migrations:
--   345 (this file) company tables and the rate-limit reservation (D5);
--   348 company verify, per-user serialization and the D7 compensation;
--   349 the same for platform super admins, on their own tables;
--   350 the emailed-link consume coordinated with the code flow (D6/D7) and
--       the late write permit;
--   351 the `auth.users` write guard, applied only after the new bundle is
--       live (see that file's header and `deploy/ijary/README.md`).
--
-- Why:
--   - Only `HMAC-SHA256(key, requestId || code)` is stored (`code_hash`); the
--     key is derived in the app from `INTEGRATIONS_MASTER_KEY`, so a database
--     dump alone does not reveal or brute-force a code.
--   - A request row exists for unknown accounts too (`user_id null`, never a
--     `code_hash`), so the response shape does not reveal whether an account
--     exists; such a row can never verify (spec B4).
--   - Rate limits live in Postgres, not in memory, so they hold across server
--     instances: `reserve_password_reset_slot` takes transaction advisory
--     locks on the account key and the IP key, counts the append-only events
--     log in the rolling windows and inserts the event, all in one call (D5).
--     The visible send limit is keyed on the identifier hash for real and
--     decoy requests alike; the per-user cap is a separate 'user_send' kind.
--   - `password_reset_inflight` holds one row per user while any password
--     write of that user is in flight: a consumed code or link, a signed-in
--     change, or a password set by staff or a super admin (D7). A transaction
--     advisory lock ends when the consume RPC commits, before that update
--     runs; this row outlives it, so a request created and delivered while the
--     first update is still in flight cannot race it. It carries its own
--     expiry, so a crashed server process never locks the user out for good.
--   - Company tables are reachable only through `company_service` (no grant to
--     `anon` / `authenticated`), with hoisted `current_company_id()` policies.
--   - Every function is `security invoker`, except `refund_whatsapp_quota`:
--     it writes `company_usage_monthly` like the definer
--     `consume_whatsapp_quota` (323) does, for `current_company_id()` only.
--
-- Rollback (after 351, 350, 349 and 348 are rolled back):
--   drop function if exists public.switch_active_whatsapp_connection(uuid, boolean);
--   drop trigger if exists provider_configs_guard_evolution_row on public.provider_configs;
--   drop function if exists public.tg_provider_configs_guard_evolution_row();
--   drop function if exists public.refund_whatsapp_quota(date);
--   drop function if exists public.reserve_reset_whatsapp_quota();
--   drop function if exists public.reserve_password_reset_slot(text, text, text);
--   drop table if exists public.password_reset_inflight;
--   drop table if exists public.password_reset_events;
--   drop table if exists public.password_reset_codes;

------------------------------------------------------------
-- 1. password_reset_codes — company-scoped code requests
------------------------------------------------------------

create table if not exists public.password_reset_codes (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references public.companies(id) on delete cascade,
  -- null for an unknown / inactive / ambiguous identifier (decoy request).
  user_id          uuid,
  audience         text not null check (audience in ('staff', 'renter')),
  identifier_hash  text not null check (length(identifier_hash) between 1 and 200),
  channel          text check (channel in ('email', 'whatsapp')),
  destination_hint text check (length(destination_hint) <= 200),
  code_hash        text check (length(code_hash) between 1 and 200),
  attempts         int not null default 0 check (attempts >= 0),
  sends            int not null default 0 check (sends >= 0),
  expires_at       timestamptz,
  last_sent_at     timestamptz,
  consumed_at      timestamptz,
  locked_at        timestamptz,
  client_ip        text check (length(client_ip) <= 100),
  created_at       timestamptz not null default now(),
  -- profiles (company_id, id) is unique (migration 255), so a request can never
  -- name a user of another company.
  foreign key (company_id, user_id)
    references public.profiles (company_id, id) on delete cascade
);

create index if not exists password_reset_codes_company_user_created_idx
  on public.password_reset_codes (company_id, user_id, created_at);
create index if not exists password_reset_codes_company_ip_created_idx
  on public.password_reset_codes (company_id, client_ip, created_at);

alter table public.password_reset_codes enable row level security;
alter table public.password_reset_codes force row level security;

revoke all on public.password_reset_codes
  from public, anon, authenticated, company_service, service_role;
grant select, insert, update on public.password_reset_codes to company_service;
grant all on public.password_reset_codes to service_role;

drop policy if exists password_reset_codes_select_company on public.password_reset_codes;
create policy password_reset_codes_select_company on public.password_reset_codes
  for select to company_service
  using (company_id = (select public.current_company_id()));

drop policy if exists password_reset_codes_insert_company on public.password_reset_codes;
create policy password_reset_codes_insert_company on public.password_reset_codes
  for insert to company_service
  with check (company_id = (select public.current_company_id()));

drop policy if exists password_reset_codes_update_company on public.password_reset_codes;
create policy password_reset_codes_update_company on public.password_reset_codes
  for update to company_service
  using (company_id = (select public.current_company_id()))
  with check (company_id = (select public.current_company_id()));

drop policy if exists password_reset_codes_service_role_all on public.password_reset_codes;
create policy password_reset_codes_service_role_all on public.password_reset_codes
  for all to service_role
  using (true)
  with check (true);

------------------------------------------------------------
-- 2. password_reset_events — append-only rate-limit log (company)
------------------------------------------------------------

create table if not exists public.password_reset_events (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references public.companies(id) on delete cascade,
  -- 'request': step 1 (limited per IP); 'send': a code asked for (limited per
  -- identifier hash, the visible limit, the same for real and decoy requests);
  -- 'user_send': a code actually delivered to a real account (the hidden per-user
  -- cap, keyed on the user id; hitting it skips delivery but answers as a send);
  -- 'reset': a password actually changed through a reset (guards the D7 compensation);
  -- 'ambiguous': a GoTrue update timed out or failed unclearly (starts the D7 hold).
  kind        text not null check (kind in ('request', 'send', 'user_send', 'reset', 'ambiguous')),
  -- identifier hash for 'request' / 'send'; user id for 'user_send', 'reset', 'ambiguous'.
  account_key text not null check (length(account_key) between 1 and 200),
  client_ip   text check (length(client_ip) <= 100),
  created_at  timestamptz not null default now()
);

create index if not exists password_reset_events_account_idx
  on public.password_reset_events (company_id, kind, account_key, created_at);
create index if not exists password_reset_events_ip_idx
  on public.password_reset_events (company_id, kind, client_ip, created_at);

alter table public.password_reset_events enable row level security;
alter table public.password_reset_events force row level security;

-- Append-only for the server role: no UPDATE / DELETE, so a limit cannot be
-- reset by rewriting history.
revoke all on public.password_reset_events
  from public, anon, authenticated, company_service, service_role;
grant select, insert on public.password_reset_events to company_service;
grant all on public.password_reset_events to service_role;

drop policy if exists password_reset_events_select_company on public.password_reset_events;
create policy password_reset_events_select_company on public.password_reset_events
  for select to company_service
  using (company_id = (select public.current_company_id()));

drop policy if exists password_reset_events_insert_company on public.password_reset_events;
create policy password_reset_events_insert_company on public.password_reset_events
  for insert to company_service
  with check (company_id = (select public.current_company_id()));

drop policy if exists password_reset_events_service_role_all on public.password_reset_events;
create policy password_reset_events_service_role_all on public.password_reset_events
  for all to service_role
  using (true)
  with check (true);

------------------------------------------------------------
-- 3. password_reset_inflight — one live recovery per user (D7)
------------------------------------------------------------

create table if not exists public.password_reset_inflight (
  company_id     uuid not null references public.companies(id) on delete cascade,
  user_id        uuid not null,
  -- A fresh attempt id minted by the call that took the reservation (never
  -- the credential id, which a reopened code or link reuses); only that
  -- attempt finalizes or releases it, so a slow caller never frees a newer one.
  owner_id       uuid not null,
  reserved_until timestamptz not null,
  -- The password write permit of this attempt (D7): null when the attempt
  -- reserves, issued right before the GoTrue call (350); while it is live
  -- the `auth.users` guard (351) lets exactly one password write of the
  -- user through and clears it in the same statement. Null once used.
  write_permit_until timestamptz,
  -- When the guard (351) spent this attempt's permit on a password write;
  -- null until then. A definitive GoTrue rejection reopens a credential only
  -- while this is null: a spent permit means another write used it.
  write_permit_spent_at timestamptz,
  primary key (company_id, user_id),
  foreign key (company_id, user_id)
    references public.profiles (company_id, id) on delete cascade
);

alter table public.password_reset_inflight enable row level security;
alter table public.password_reset_inflight force row level security;

-- DELETE is granted, unlike the events log: a reservation is transient state
-- released on a clean outcome, not history.
revoke all on public.password_reset_inflight
  from public, anon, authenticated, company_service, service_role;
grant select, insert, update, delete on public.password_reset_inflight to company_service;
grant all on public.password_reset_inflight to service_role;

drop policy if exists password_reset_inflight_company_all on public.password_reset_inflight;
create policy password_reset_inflight_company_all on public.password_reset_inflight
  for all to company_service
  using (company_id = (select public.current_company_id()))
  with check (company_id = (select public.current_company_id()));

drop policy if exists password_reset_inflight_service_role_all on public.password_reset_inflight;
create policy password_reset_inflight_service_role_all on public.password_reset_inflight
  for all to service_role
  using (true)
  with check (true);

------------------------------------------------------------
-- 4. Rate-limit reservation (D5)
------------------------------------------------------------

/*
 * يحجز خانة في حدود المعدل ذرّياً قبل أي إرسال لشركة الطلب: يقفل مفتاح الحساب
 * ومفتاح عنوان IP، ويعدّ الأحداث في النوافذ الزمنية، ويسجل الحدث إن كان مسموحاً.
 *
 * Limits (spec B5): 'request' — at most 10 per client IP per 15 minutes;
 * 'send' and 'user_send' — at most 3 per key per 15 minutes and 10 per 24
 * hours, each kind counted on its own. The caller keys 'send' on the
 * identifier hash, so the limit the browser can see behaves the same for a
 * real account and an unknown one, and 'user_send' on the user id, so typing
 * the same account under several identifiers still reaches it at most that
 * often; the caller hides a 'user_send' refusal behind the usual answer. A refused
 * call inserts nothing, so hammering a refused key does not extend its window.
 * Advisory locks are transaction-scoped: a PostgREST RPC is one transaction,
 * so two concurrent calls on the same key serialize and cannot both pass.
 * Returns 'allowed' | 'ip_limited' | 'account_limited'.
 */
create or replace function public.reserve_password_reset_slot(
  p_kind text,
  p_account_key text,
  p_client_ip text
)
returns text
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  if p_kind not in ('request', 'send', 'user_send') then
    raise exception 'RESET_EVENT_KIND_INVALID' using errcode = '22023';
  end if;

  if p_kind = 'request' then
    perform pg_advisory_xact_lock(
      hashtextextended('pwreset:ip:' || v_company::text || ':' || coalesce(p_client_ip, ''), 0));
    if (select count(*) from public.password_reset_events
         where company_id = v_company and kind = 'request'
           and client_ip is not distinct from p_client_ip
           and created_at > now() - interval '15 minutes') >= 10 then
      return 'ip_limited';
    end if;
  else
    perform pg_advisory_xact_lock(
      hashtextextended('pwreset:' || p_kind || ':' || v_company::text || ':' || p_account_key, 0));
    if (select count(*) from public.password_reset_events
         where company_id = v_company and kind = p_kind and account_key = p_account_key
           and created_at > now() - interval '15 minutes') >= 3
       or (select count(*) from public.password_reset_events
         where company_id = v_company and kind = p_kind and account_key = p_account_key
           and created_at > now() - interval '24 hours') >= 10 then
      return 'account_limited';
    end if;
  end if;

  insert into public.password_reset_events (company_id, kind, account_key, client_ip)
  values (v_company, p_kind, p_account_key, p_client_ip);
  return 'allowed';
end;
$$;

revoke execute on function public.reserve_password_reset_slot(text, text, text) from public, anon, authenticated;
grant execute on function public.reserve_password_reset_slot(text, text, text) to company_service;

-- An earlier draft of this file refunded the month of the refund itself.
drop function if exists public.refund_whatsapp_quota();

/*
 * يحجز رسالة واتساب واحدة من حصة الشركة الشهرية لرمز الاستعادة، ويعيد الشهر الذي حُسبت
 * عليه، أو null إن نفدت الحصة.
 *
 * Wraps `consume_whatsapp_quota` (323, released, so its signature stays).
 * Both compute the month from `now()`, the transaction start, inside this one
 * call, so the month returned is always the month that was charged. The
 * caller keeps it for `refund_whatsapp_quota`, which runs in a later
 * transaction, possibly after midnight in Asia/Kuwait.
 */
create or replace function public.reserve_reset_whatsapp_quota()
returns date
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_month date := date_trunc('month', now() at time zone 'Asia/Kuwait')::date;
begin
  if public.consume_whatsapp_quota() then
    return v_month;
  end if;
  return null;
end;
$$;

revoke all on function public.reserve_reset_whatsapp_quota() from public, anon, authenticated;
grant execute on function public.reserve_reset_whatsapp_quota() to company_service;

/*
 * يعيد رسالة واتساب واحدة إلى حصة الشهر الذي حُجزت عليه للشركة الحالية، بعد حجز لم
 * يُرسَل عليه شيء.
 *
 * The reset code flow reserves the quota (`reserve_reset_whatsapp_quota`)
 * before it claims the request row; when the claim is lost or refused, no
 * message goes out, so the reservation is handed back here. `p_month` is the
 * month that reservation returned, never the month of the refund: the two run
 * in separate transactions. Same company context and same advisory lock key
 * as the consume of that month, so a refund never races it; the counter
 * never drops below zero.
 */
create or replace function public.refund_whatsapp_quota(p_month date)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_company_id uuid := public.current_company_id();
  v_month      date := date_trunc('month', p_month)::date;
begin
  if v_company_id is null or p_month is null then
    return;
  end if;
  perform pg_advisory_xact_lock(
    hashtext('company_limits_whatsapp:' || v_company_id::text || ':' || v_month::text)
  );
  update public.company_usage_monthly u
     set whatsapp_sent = greatest(u.whatsapp_sent - 1, 0)
   where u.company_id = v_company_id and u.month = v_month;
end;
$$;

revoke all on function public.refund_whatsapp_quota(date) from public, anon, authenticated;
grant execute on function public.refund_whatsapp_quota(date) to company_service;

------------------------------------------------------------
-- 6. D1 guard on evolution_api row in provider_configs
------------------------------------------------------------

/*
 * يمنع أدوار المتصفح من إنشاء أو تعديل أو حذف صف `evolution_api` في `provider_configs`
 * إلا لمن يملك صلاحيتَي `settings.integrations` و`users.update` معاً (D1).
 *
 * Staff reset codes are delivered through the company's paired Evolution
 * WhatsApp account, so whoever can pair or manage that session (or point the
 * `evolution_api` row at another Evolution server) can read every reset code.
 * Reads the request role like `tg_provider_configs_guard_email_rows` (344);
 * `company_service` and `service_role` are not affected.
 */
create or replace function public.tg_provider_configs_guard_evolution_row()
returns trigger
language plpgsql
security invoker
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
     and (v_provider = 'evolution_api'
          or (tg_op = 'UPDATE' and old.provider::text = 'evolution_api'))
     and not (
       coalesce((select public.has_permission((select auth.uid()), 'settings.integrations')), false)
       and coalesce((select public.has_permission((select auth.uid()), 'users.update')), false)
     )
  then
    raise exception 'EVOLUTION_SESSION_D1: managing the WhatsApp session needs settings.integrations and users.update'
      using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke execute on function public.tg_provider_configs_guard_evolution_row() from public, anon;

drop trigger if exists provider_configs_guard_evolution_row on public.provider_configs;
create trigger provider_configs_guard_evolution_row
  before insert or update or delete on public.provider_configs
  for each row execute function public.tg_provider_configs_guard_evolution_row();

------------------------------------------------------------
-- 7. Atomic switch of active WhatsApp connection
------------------------------------------------------------

/*
 * يبدّل اتصال واتساب النشط للشركة ذرّياً في معاملة واحدة، مع قفل صفوف الشركة
 * ومنع استبدال `evolution_qr` النشط دون إذن صريح (D1).
 *
 * Replaces the two-step PostgREST deactivate/activate pattern so a failure on
 * activation (such as a concurrent switch or an active `phone_number_id`
 * unique-index conflict) rolls back the deactivation in the same transaction,
 * never leaving the company with no active channel or restoring a row that was
 * disconnected concurrently. Runs as `security invoker` (off the definer
 * allow-list) and is granted only to `company_service`.
 */
create or replace function public.switch_active_whatsapp_connection(
  _connection_id uuid,
  _may_replace_evolution boolean
)
returns public.whatsapp_connections
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_company_id uuid := (select public.current_company_id());
  v_target     public.whatsapp_connections;
begin
  if v_company_id is null then
    raise exception 'COMPANY_REQUIRED';
  end if;

  -- Lock all of the company's connection rows in deterministic order so
  -- concurrent switches serialize cleanly without deadlocking.
  perform 1
    from public.whatsapp_connections
   where company_id = v_company_id
   order by id
     for update;

  select *
    into v_target
    from public.whatsapp_connections
   where id = _connection_id
     and company_id = v_company_id;

  if not found then
    raise exception 'WHATSAPP_CONNECTION_NOT_FOUND';
  end if;

  if not coalesce(_may_replace_evolution, false)
     and exists (
       select 1
         from public.whatsapp_connections
        where company_id = v_company_id
          and is_active = true
          and method = 'evolution_qr'
          and id <> _connection_id
     )
  then
    raise exception 'WHATSAPP_ACTIVE_METHOD_CHANGED: active evolution_qr connection cannot be replaced without permission';
  end if;

  update public.whatsapp_connections
     set is_active = false
   where company_id = v_company_id
     and is_active = true
     and id <> _connection_id;

  update public.whatsapp_connections
     set is_active = true
   where id = _connection_id
     and company_id = v_company_id
  returning * into v_target;

  return v_target;
end;
$$;

revoke all on function public.switch_active_whatsapp_connection(uuid, boolean) from public, anon, authenticated;
grant execute on function public.switch_active_whatsapp_connection(uuid, boolean) to company_service;
