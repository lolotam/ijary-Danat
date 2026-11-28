-- 345_password_reset_codes.sql
--
-- يضيف استعادة كلمة المرور برمز من 6 أرقام: جدول طلبات الرموز لموظفي الشركة
-- والمستأجرين، وجدول مماثل لمشرفي المنصة، وسجلاً إلحاقياً للأحداث تُحسب منه
-- حدود المعدل، ودوال ذرّية للحجز والتحقق والتراجع.
--
-- Why:
--   - Only `HMAC-SHA256(key, requestId || code)` is stored (`code_hash`); the
--     key is derived in the app from `INTEGRATIONS_MASTER_KEY`, so a database
--     dump alone does not reveal or brute-force a code.
--   - A request row exists for unknown accounts too (`user_id null`, never a
--     `code_hash`), so the response shape does not reveal whether an account
--     exists; such a row can never verify (spec B4).
--   - Verification is one statement under a row lock
--     (`consume_password_reset_code`): two concurrent attempts cannot both win,
--     and the 5th wrong code locks the request (spec B5).
--   - Rate limits live in Postgres, not in memory, so they hold across server
--     instances: `reserve_password_reset_slot` takes transaction advisory
--     locks on the account key and the IP key, counts the append-only events
--     log in the rolling windows and inserts the event, all in one call (D5).
--     The visible send limit is keyed on the identifier hash for real and
--     decoy requests alike; the per-user cap is a separate 'user_send' kind.
--   - D7: every consume (code, or the emailed link token through
--     `consume_password_reset_token`) first takes a per-user transaction
--     advisory lock, then invalidates the user's other open codes and link
--     tokens, so of two concurrent recovery attempts for one user only one can
--     reach the password update. `unconsume_password_reset_code` reopens a
--     request only after a definitive GoTrue refusal, and only when no 'reset'
--     event for that user was logged since the consume. An ambiguous GoTrue
--     outcome (timeout, network, 5xx) logs an 'ambiguous' event; for two
--     minutes every consume of that user with a valid code or link returns
--     'held', so a late commit of the earlier update cannot land after a newer
--     reset (a wrong code still reads 'invalid', so the hold is no oracle).
--   - Company tables are reachable only through `company_service` (no grant to
--     `anon` / `authenticated`), with hoisted `current_company_id()` policies.
--     Platform tables have no `company_id` and are reachable only through
--     `service_role`, like `platform_mfa_recovery_codes` (343).
--   - Every function is `security invoker`: the caller's role and RLS decide
--     what it can touch, so no definer allow-list entry is needed.
--
-- Rollback:
--   drop function if exists public.record_password_reset_ambiguous(uuid);
--   drop function if exists public.record_platform_password_reset_ambiguous(uuid);
--   drop function if exists public.password_reset_held(uuid);
--   drop function if exists public.platform_password_reset_held(uuid);
--   drop function if exists public.lock_password_reset_user(text, uuid);
--   drop function if exists public.consume_password_reset_token(text);
--   drop function if exists public.record_password_reset_success(uuid);
--   drop function if exists public.record_platform_password_reset_success(uuid);
--   drop function if exists public.reserve_password_reset_slot(text, text, text);
--   drop function if exists public.consume_password_reset_code(uuid, text);
--   drop function if exists public.unconsume_password_reset_code(uuid);
--   drop function if exists public.reserve_platform_password_reset_slot(text, text, text);
--   drop function if exists public.consume_platform_password_reset_code(uuid, text);
--   drop function if exists public.unconsume_platform_password_reset_code(uuid);
--   drop table if exists public.password_reset_events;
--   drop table if exists public.password_reset_codes;
--   drop table if exists public.platform_password_reset_events;
--   drop table if exists public.platform_password_reset_codes;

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
-- 3. Platform tables (super admin), service_role only
------------------------------------------------------------

create table if not exists public.platform_password_reset_codes (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid references auth.users(id) on delete cascade,
  identifier_hash  text not null check (length(identifier_hash) between 1 and 200),
  destination_hint text check (length(destination_hint) <= 200),
  code_hash        text check (length(code_hash) between 1 and 200),
  attempts         int not null default 0 check (attempts >= 0),
  sends            int not null default 0 check (sends >= 0),
  expires_at       timestamptz,
  last_sent_at     timestamptz,
  consumed_at      timestamptz,
  locked_at        timestamptz,
  client_ip        text check (length(client_ip) <= 100),
  created_at       timestamptz not null default now()
);

create index if not exists platform_password_reset_codes_user_created_idx
  on public.platform_password_reset_codes (user_id, created_at);

alter table public.platform_password_reset_codes enable row level security;
alter table public.platform_password_reset_codes force row level security;

revoke all on public.platform_password_reset_codes
  from public, anon, authenticated, company_service, service_role;
grant all on public.platform_password_reset_codes to service_role;

drop policy if exists platform_password_reset_codes_service_role_all on public.platform_password_reset_codes;
create policy platform_password_reset_codes_service_role_all on public.platform_password_reset_codes
  for all to service_role
  using (true)
  with check (true);

create table if not exists public.platform_password_reset_events (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('request', 'send', 'user_send', 'reset', 'ambiguous')),
  account_key text not null check (length(account_key) between 1 and 200),
  client_ip   text check (length(client_ip) <= 100),
  created_at  timestamptz not null default now()
);

create index if not exists platform_password_reset_events_account_idx
  on public.platform_password_reset_events (kind, account_key, created_at);
create index if not exists platform_password_reset_events_ip_idx
  on public.platform_password_reset_events (kind, client_ip, created_at);

alter table public.platform_password_reset_events enable row level security;
alter table public.platform_password_reset_events force row level security;

revoke all on public.platform_password_reset_events
  from public, anon, authenticated, company_service, service_role;
grant select, insert on public.platform_password_reset_events to service_role;

drop policy if exists platform_password_reset_events_service_role_all on public.platform_password_reset_events;
create policy platform_password_reset_events_service_role_all on public.platform_password_reset_events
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

/*
 * يحجز خانة في حدود معدل استعادة كلمة مرور مشرف المنصة، بنفس قواعد الشركة.
 *
 * Separate from the company function so platform resets never share counters
 * (or a company context) with any company.
 */
create or replace function public.reserve_platform_password_reset_slot(
  p_kind text,
  p_account_key text,
  p_client_ip text
)
returns text
language plpgsql
security invoker
set search_path = public
as $$
begin
  if p_kind not in ('request', 'send', 'user_send') then
    raise exception 'RESET_EVENT_KIND_INVALID' using errcode = '22023';
  end if;

  if p_kind = 'request' then
    perform pg_advisory_xact_lock(
      hashtextextended('pwreset:platform:ip:' || coalesce(p_client_ip, ''), 0));
    if (select count(*) from public.platform_password_reset_events
         where kind = 'request' and client_ip is not distinct from p_client_ip
           and created_at > now() - interval '15 minutes') >= 10 then
      return 'ip_limited';
    end if;
  else
    perform pg_advisory_xact_lock(
      hashtextextended('pwreset:platform:' || p_kind || ':' || p_account_key, 0));
    if (select count(*) from public.platform_password_reset_events
         where kind = p_kind and account_key = p_account_key
           and created_at > now() - interval '15 minutes') >= 3
       or (select count(*) from public.platform_password_reset_events
         where kind = p_kind and account_key = p_account_key
           and created_at > now() - interval '24 hours') >= 10 then
      return 'account_limited';
    end if;
  end if;

  insert into public.platform_password_reset_events (kind, account_key, client_ip)
  values (p_kind, p_account_key, p_client_ip);
  return 'allowed';
end;
$$;

------------------------------------------------------------
-- 5. Atomic verify (B5), per-user serialization and the D7 compensation
------------------------------------------------------------

/*
 * يقفل استعادة كلمة مرور مستخدم واحد حتى نهاية المعاملة، لتتسلسل كل محاولات
 * الاستهلاك والتراجع له (رمزاً كانت أو رابطاً).
 *
 * User ids are global uuids, so one key serves the company code flow and the
 * emailed link flow alike; the platform uses its own scope.
 */
create or replace function public.lock_password_reset_user(p_scope text, p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  select pg_advisory_xact_lock(
    hashtextextended('pwreset:user:' || p_scope || ':' || p_user_id::text, 0));
$$;

/*
 * يخبر هل المستخدم في فترة الانتظار بعد نتيجة غامضة من GoTrue (D7)، داخل الشركة.
 *
 * A timed-out GoTrue update may still commit after the caller gave up. For two
 * minutes (far above the 10 s timeout the server sets on that call) no new
 * consume of that user's code or link is accepted, so a late write of the
 * earlier attempt can never land after a newer reset.
 */
create or replace function public.password_reset_held(p_user_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select exists (
    select 1 from public.password_reset_events e
     where e.company_id = (select public.current_company_id())
       and e.kind = 'ambiguous'
       and e.account_key = p_user_id::text
       and e.created_at > now() - interval '2 minutes');
$$;

/*
 * يخبر هل مشرف المنصة في فترة الانتظار بعد نتيجة غامضة من GoTrue (D7).
 */
create or replace function public.platform_password_reset_held(p_user_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select exists (
    select 1 from public.platform_password_reset_events e
     where e.kind = 'ambiguous'
       and e.account_key = p_user_id::text
       and e.created_at > now() - interval '2 minutes');
$$;

/*
 * يسجل نتيجة غامضة لتحديث كلمة مرور مستخدم الشركة، فتبدأ فترة الانتظار (D7).
 */
create or replace function public.record_password_reset_ambiguous(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.password_reset_events (company_id, kind, account_key)
  values ((select public.current_company_id()), 'ambiguous', p_user_id::text);
$$;

/*
 * يسجل نتيجة غامضة لتحديث كلمة مرور مشرف المنصة، فتبدأ فترة الانتظار (D7).
 */
create or replace function public.record_platform_password_reset_ambiguous(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.platform_password_reset_events (kind, account_key)
  values ('ambiguous', p_user_id::text);
$$;

/*
 * يتحقق من رمز طلب الاستعادة ذرّياً: يقفل المستخدم ثم الصف، يرفض المستهلك والمقفل
 * والمنتهي، ويزيد المحاولات عند الخطأ ويقفل الطلب عند الخطأ الخامس، وعند النجاح
 * يستهلكه ويُبطل بقية رموز المستخدم وروابطه المفتوحة ويعيد معرّف المستخدم.
 *
 * Status: 'ok' | 'invalid' | 'locked' | 'expired' | 'consumed' | 'held'. A row of
 * another company is invisible under RLS and reads as 'invalid', exactly like
 * an unknown id. A decoy row has no `code_hash` or user, so it can only fail.
 * The user lock is taken before the row lock, the order every function here
 * uses, so two of them can never deadlock. The D7 hold is checked only once
 * the code matched: answering 'held' to any guess would tell a caller holding
 * nothing but a request id that a real account sits behind it, while a decoy
 * row can never be held.
 */
create or replace function public.consume_password_reset_code(p_id uuid, p_code_hash text)
returns table (status text, user_id uuid)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_codes%rowtype;
begin
  select c.user_id into v_user
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company;
  if v_user is not null then
    perform public.lock_password_reset_user('company', v_user);
  end if;

  select * into v_row
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company
   for update;

  if not found then
    return query select 'invalid'::text, null::uuid;
    return;
  end if;
  if v_row.consumed_at is not null then
    return query select 'consumed'::text, null::uuid;
    return;
  end if;
  if v_row.locked_at is not null then
    return query select 'locked'::text, null::uuid;
    return;
  end if;
  if v_row.expires_at is null or v_row.expires_at <= now() then
    return query select 'expired'::text, null::uuid;
    return;
  end if;

  if v_row.code_hash is null or v_row.user_id is null or v_row.code_hash <> p_code_hash then
    update public.password_reset_codes c
       set attempts = c.attempts + 1,
           locked_at = case when c.attempts + 1 >= 5 then now() else null end
     where c.id = v_row.id;
    return query select
      (case when v_row.attempts + 1 >= 5 then 'locked' else 'invalid' end)::text,
      null::uuid;
    return;
  end if;
  if public.password_reset_held(v_row.user_id) then
    return query select 'held'::text, null::uuid;
    return;
  end if;

  update public.password_reset_codes c set consumed_at = now() where c.id = v_row.id;
  update public.password_reset_codes c
     set consumed_at = now()
   where c.company_id = v_row.company_id and c.user_id = v_row.user_id
     and c.id <> v_row.id and c.consumed_at is null;
  update public.password_reset_tokens t
     set used_at = now()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  return query select 'ok'::text, v_row.user_id;
end;
$$;

/*
 * يستهلك رابط استعادة كلمة المرور المرسل بالبريد ذرّياً تحت قفل المستخدم نفسه،
 * ويُبطل بقية روابط المستخدم ورموزه المفتوحة (D6/D7).
 *
 * Status: 'ok' | 'invalid' | 'expired' | 'consumed' | 'held'. The token is found by its
 * hash (unique index of migration 314); RLS limits it to the request company.
 */
create or replace function public.consume_password_reset_token(p_token_hash text)
returns table (status text, user_id uuid, token_id uuid)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_tokens%rowtype;
begin
  select t.user_id into v_user
    from public.password_reset_tokens t
   where t.token_hash = p_token_hash and t.company_id = v_company;
  if v_user is null then
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  perform public.lock_password_reset_user('company', v_user);
  if public.password_reset_held(v_user) then
    return query select 'held'::text, null::uuid, null::uuid;
    return;
  end if;

  select * into v_row
    from public.password_reset_tokens t
   where t.token_hash = p_token_hash and t.company_id = v_company
   for update;
  if v_row.used_at is not null then
    return query select 'consumed'::text, null::uuid, null::uuid;
    return;
  end if;
  if v_row.expires_at <= now() then
    return query select 'expired'::text, null::uuid, null::uuid;
    return;
  end if;

  update public.password_reset_tokens t
     set used_at = now()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  update public.password_reset_codes c
     set consumed_at = now()
   where c.company_id = v_row.company_id and c.user_id = v_row.user_id and c.consumed_at is null;
  return query select 'ok'::text, v_row.user_id, v_row.id;
end;
$$;

/*
 * يسجل أن كلمة مرور المستخدم تغيّرت فعلاً عبر الاستعادة، ليمنع إعادة فتح طلب أقدم.
 */
create or replace function public.record_password_reset_success(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.password_reset_events (company_id, kind, account_key)
  values ((select public.current_company_id()), 'reset', p_user_id::text);
$$;

/*
 * يعيد فتح طلب استُهلك للتو حين يرفض GoTrue كلمة المرور الجديدة رفضاً قاطعاً،
 * ليحاول المستخدم ثانية داخل مدة الصلاحية (D7). يعيد true إن أُعيد الفتح.
 *
 * Refused when the row is not consumed, is locked, or when any reset of the
 * same user succeeded since this consume: reopening then would hand out a
 * working credential after the password already changed. Only this row
 * reopens; the requests and links its consume invalidated stay closed.
 */
create or replace function public.unconsume_password_reset_code(p_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_codes%rowtype;
begin
  select c.user_id into v_user
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company;
  if v_user is null then
    return false;
  end if;
  perform public.lock_password_reset_user('company', v_user);

  select * into v_row
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company
   for update;
  if v_row.consumed_at is null or v_row.locked_at is not null then
    return false;
  end if;
  if exists (
    select 1 from public.password_reset_events e
     where e.company_id = v_company and e.kind = 'reset'
       and e.account_key = v_user::text and e.created_at >= v_row.consumed_at
  ) then
    return false;
  end if;

  update public.password_reset_codes c set consumed_at = null where c.id = v_row.id;
  return true;
end;
$$;

/*
 * يتحقق من رمز استعادة كلمة مرور مشرف المنصة ذرّياً بنفس قواعد الشركة، ويُبطل
 * بقية طلبات المشرف المفتوحة عند النجاح.
 */
create or replace function public.consume_platform_password_reset_code(p_id uuid, p_code_hash text)
returns table (status text, user_id uuid)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid;
  v_row public.platform_password_reset_codes%rowtype;
begin
  select c.user_id into v_user from public.platform_password_reset_codes c where c.id = p_id;
  if v_user is not null then
    perform public.lock_password_reset_user('platform', v_user);
  end if;

  select * into v_row from public.platform_password_reset_codes c where c.id = p_id for update;

  if not found then
    return query select 'invalid'::text, null::uuid;
    return;
  end if;
  if v_row.consumed_at is not null then
    return query select 'consumed'::text, null::uuid;
    return;
  end if;
  if v_row.locked_at is not null then
    return query select 'locked'::text, null::uuid;
    return;
  end if;
  if v_row.expires_at is null or v_row.expires_at <= now() then
    return query select 'expired'::text, null::uuid;
    return;
  end if;

  if v_row.code_hash is null or v_row.user_id is null or v_row.code_hash <> p_code_hash then
    update public.platform_password_reset_codes c
       set attempts = c.attempts + 1,
           locked_at = case when c.attempts + 1 >= 5 then now() else null end
     where c.id = v_row.id;
    return query select
      (case when v_row.attempts + 1 >= 5 then 'locked' else 'invalid' end)::text,
      null::uuid;
    return;
  end if;
  if public.platform_password_reset_held(v_row.user_id) then
    return query select 'held'::text, null::uuid;
    return;
  end if;

  update public.platform_password_reset_codes c set consumed_at = now() where c.id = v_row.id;
  update public.platform_password_reset_codes c
     set consumed_at = now()
   where c.user_id = v_row.user_id and c.id <> v_row.id and c.consumed_at is null;
  return query select 'ok'::text, v_row.user_id;
end;
$$;

/*
 * يسجل نجاح استعادة كلمة مرور مشرف المنصة.
 */
create or replace function public.record_platform_password_reset_success(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.platform_password_reset_events (kind, account_key)
  values ('reset', p_user_id::text);
$$;

/*
 * يعيد فتح طلب استعادة مشرف المنصة بعد رفض قاطع من GoTrue، بنفس شروط الشركة.
 */
create or replace function public.unconsume_platform_password_reset_code(p_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid;
  v_row public.platform_password_reset_codes%rowtype;
begin
  select c.user_id into v_user from public.platform_password_reset_codes c where c.id = p_id;
  if v_user is null then
    return false;
  end if;
  perform public.lock_password_reset_user('platform', v_user);

  select * into v_row from public.platform_password_reset_codes c where c.id = p_id for update;
  if v_row.consumed_at is null or v_row.locked_at is not null then
    return false;
  end if;
  if exists (
    select 1 from public.platform_password_reset_events e
     where e.kind = 'reset' and e.account_key = v_user::text
       and e.created_at >= v_row.consumed_at
  ) then
    return false;
  end if;

  update public.platform_password_reset_codes c set consumed_at = null where c.id = v_row.id;
  return true;
end;
$$;

revoke execute on function public.lock_password_reset_user(text, uuid) from public, anon, authenticated;
grant execute on function public.lock_password_reset_user(text, uuid) to company_service, service_role;

revoke execute on function public.reserve_password_reset_slot(text, text, text) from public, anon, authenticated;
revoke execute on function public.consume_password_reset_code(uuid, text) from public, anon, authenticated;
revoke execute on function public.consume_password_reset_token(text) from public, anon, authenticated;
revoke execute on function public.record_password_reset_success(uuid) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_code(uuid) from public, anon, authenticated;
grant execute on function public.reserve_password_reset_slot(text, text, text) to company_service;
grant execute on function public.consume_password_reset_code(uuid, text) to company_service;
grant execute on function public.consume_password_reset_token(text) to company_service;
grant execute on function public.record_password_reset_success(uuid) to company_service;
grant execute on function public.unconsume_password_reset_code(uuid) to company_service;
revoke execute on function public.record_password_reset_ambiguous(uuid) from public, anon, authenticated;
revoke execute on function public.password_reset_held(uuid) from public, anon, authenticated;
grant execute on function public.record_password_reset_ambiguous(uuid) to company_service;
grant execute on function public.password_reset_held(uuid) to company_service;

revoke execute on function public.reserve_platform_password_reset_slot(text, text, text)
  from public, anon, authenticated, company_service;
revoke execute on function public.consume_platform_password_reset_code(uuid, text)
  from public, anon, authenticated, company_service;
revoke execute on function public.record_platform_password_reset_success(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.unconsume_platform_password_reset_code(uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.reserve_platform_password_reset_slot(text, text, text) to service_role;
grant execute on function public.consume_platform_password_reset_code(uuid, text) to service_role;
grant execute on function public.record_platform_password_reset_success(uuid) to service_role;
grant execute on function public.unconsume_platform_password_reset_code(uuid) to service_role;
revoke execute on function public.record_platform_password_reset_ambiguous(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.platform_password_reset_held(uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.record_platform_password_reset_ambiguous(uuid) to service_role;
grant execute on function public.platform_password_reset_held(uuid) to service_role;
