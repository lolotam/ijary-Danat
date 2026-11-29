-- 349_platform_password_reset_codes.sql
--
-- يضيف استعادة كلمة مرور مشرف المنصة برمز من 6 أرقام على جداول المنصة وحدها:
-- طلبات الرموز، وسجل الأحداث لحدود المعدل، وحجز «قيد التنفيذ» مع تصريح الكتابة،
-- ودوال الحجز والتحقق الذرّي وفترة الانتظار والتراجع والإنهاء، بنفس قواعد الشركة
-- (345، 348، 350).
--
-- Depends on 348 (`lock_password_reset_user`, `password_reset_inflight_ttl`,
-- `password_write_permit_ttl`) and 317 (`platform_admins`, `platform_audit_log`).
--
-- Why:
--   - Platform tables have no `company_id` and are reachable only through
--     `service_role`, like `platform_mfa_recovery_codes` (343), so platform
--     resets never share counters (or a company context) with any company.
--   - The consume rechecks the active platform roster: a code sent to someone
--     removed from `platform_admins` since then reads 'invalid'. Its lockout
--     audit row is written by the same statement (spec B5).
--   - D7 exactly as the company flow (348): every password write of a super
--     admin (code consume or the signed-in change) takes a reservation owned
--     by a fresh attempt id and carrying the write permit that the
--     `auth.users` guard of migration 350 consumes. Release, the ambiguous
--     hold and the finalize match that attempt id.
--
-- Rollback (before 348):
--   drop function if exists public.finalize_platform_password_reset(uuid, uuid);
--   drop function if exists public.revoke_platform_password_reset_codes(uuid);
--   drop function if exists public.unconsume_platform_password_reset_code(uuid);
--   drop function if exists public.consume_platform_password_reset_code(uuid, text, text);
--   drop function if exists public.release_platform_password_reset_inflight(uuid, uuid);
--   drop function if exists public.record_platform_password_reset_ambiguous(uuid, uuid);
--   drop function if exists public.reserve_platform_password_write(uuid);
--   drop function if exists public.begin_platform_password_reset_inflight(uuid);
--   drop function if exists public.platform_password_reset_held(uuid);
--   drop function if exists public.reserve_platform_password_reset_slot(text, text, text);
--   drop table if exists public.platform_password_reset_inflight;
--   drop table if exists public.platform_password_reset_events;
--   drop table if exists public.platform_password_reset_codes;

------------------------------------------------------------
-- 1. Platform tables (super admin), service_role only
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

create table if not exists public.platform_password_reset_inflight (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  -- A fresh attempt id per reservation, never the request id; only it
  -- releases, holds or finalizes the reservation.
  owner_id       uuid not null,
  reserved_until timestamptz not null,
  -- The password write permit of this attempt (migration 350 guard): one
  -- password write of the user may land while it is live. Null once used.
  write_permit_until timestamptz
);

alter table public.platform_password_reset_inflight enable row level security;
alter table public.platform_password_reset_inflight force row level security;

revoke all on public.platform_password_reset_inflight
  from public, anon, authenticated, company_service, service_role;
grant select, insert, update, delete on public.platform_password_reset_inflight to service_role;

drop policy if exists platform_password_reset_inflight_service_role_all on public.platform_password_reset_inflight;
create policy platform_password_reset_inflight_service_role_all on public.platform_password_reset_inflight
  for all to service_role
  using (true)
  with check (true);

------------------------------------------------------------
-- 2. Rate-limit reservation (D5)
------------------------------------------------------------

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
-- 3. Hold, reservation, release, ambiguous hold and finalize (D7)
------------------------------------------------------------

/*
 * يخبر هل مشرف المنصة ممنوع مؤقتاً من بدء كتابة كلمة مرور (D7): كتابة أخرى له قيد
 * التنفيذ، أو نتيجة غامضة من GoTrue قبل أقل من دقيقتين.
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
       and e.created_at > now() - interval '2 minutes')
  or exists (
    select 1 from public.platform_password_reset_inflight i
     where i.user_id = p_user_id and i.reserved_until > now());
$$;

/*
 * يسجّل حجز «قيد التنفيذ» وتصريح الكتابة لمشرف المنصة باسم محاولة جديدة، ويعيد معرّفها.
 *
 * Called only under the user lock after a held check passed, so any row it
 * overwrites has already expired.
 */
create or replace function public.begin_platform_password_reset_inflight(p_user_id uuid)
returns uuid
language sql
security invoker
set search_path = public
as $$
  insert into public.platform_password_reset_inflight
    (user_id, owner_id, reserved_until, write_permit_until)
  values (p_user_id, gen_random_uuid(),
          now() + public.password_reset_inflight_ttl(),
          now() + public.password_write_permit_ttl())
  on conflict on constraint platform_password_reset_inflight_pkey do update
    set owner_id = excluded.owner_id,
        reserved_until = excluded.reserved_until,
        write_permit_until = excluded.write_permit_until
  returning owner_id;
$$;

/*
 * يحجز كتابة كلمة مرور مشرف المنصة بعد الدخول (تغييرها من صفحة الحساب)، ويعيد معرّف
 * المحاولة أو null إن كانت كتابة أخرى له قيد التنفيذ أو في فترة الانتظار.
 */
create or replace function public.reserve_platform_password_write(p_user_id uuid)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.lock_password_reset_user('platform', p_user_id);
  if not exists (select 1 from public.platform_admins a where a.user_id = p_user_id) then
    raise exception 'PASSWORD_WRITE_USER_UNKNOWN' using errcode = '22023';
  end if;
  if public.platform_password_reset_held(p_user_id) then
    return null;
  end if;
  return public.begin_platform_password_reset_inflight(p_user_id);
end;
$$;

/*
 * يسجل نتيجة غامضة لتحديث كلمة مرور مشرف المنصة فتبدأ فترة الانتظار، فقط إن كان
 * الحجز ما زال لهذه المحاولة. يعيد true إن سُجّل الانتظار.
 *
 * A reservation that already belongs to a newer attempt is left untouched.
 */
create or replace function public.record_platform_password_reset_ambiguous(
  p_user_id uuid,
  p_attempt_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.lock_password_reset_user('platform', p_user_id);
  delete from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  if not found then
    return false;
  end if;
  insert into public.platform_password_reset_events (kind, account_key)
  values ('ambiguous', p_user_id::text);
  return true;
end;
$$;

/*
 * يحرّر حجز «قيد التنفيذ» لمشرف المنصة بعد نتيجة واضحة لم تغيّر كلمة المرور، لصاحب
 * المحاولة وحده. يعيد true إن كان الحجز له.
 */
create or replace function public.release_platform_password_reset_inflight(
  p_user_id uuid,
  p_attempt_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  delete from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return found;
end;
$$;

------------------------------------------------------------
-- 4. Atomic verify (B5) and the D7 compensation
------------------------------------------------------------

/*
 * يتحقق من رمز استعادة كلمة مرور مشرف المنصة ذرّياً بنفس قواعد الشركة (ويدقّق القفل
 * عند الخطأ الخامس في العبارة نفسها)، ويُبطل بقية طلبات المشرف المفتوحة ويحجز الكتابة
 * باسم محاولة جديدة عند النجاح.
 *
 * A matching code of a user no longer on the active platform roster reads
 * 'invalid', without counting an attempt.
 */
create or replace function public.consume_platform_password_reset_code(
  p_id uuid,
  p_code_hash text,
  p_client_ip text default null
)
returns table (status text, user_id uuid, attempt_id uuid)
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
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  if v_row.consumed_at is not null then
    return query select 'consumed'::text, null::uuid, null::uuid;
    return;
  end if;
  if v_row.locked_at is not null then
    return query select 'locked'::text, null::uuid, null::uuid;
    return;
  end if;
  if v_row.expires_at is null or v_row.expires_at <= now() then
    return query select 'expired'::text, null::uuid, null::uuid;
    return;
  end if;

  if v_row.code_hash is null or v_row.user_id is null or p_code_hash is null
     or v_row.code_hash is distinct from p_code_hash then
    update public.platform_password_reset_codes c
       set attempts = c.attempts + 1,
           locked_at = case when c.attempts + 1 >= 5 then now() else null end
     where c.id = v_row.id;
    -- The row was not locked above, so this is the one attempt that locks it.
    if v_row.attempts + 1 >= 5 and v_row.user_id is not null then
      insert into public.platform_audit_log (actor_id, action, entity, entity_id, after, ip)
      values (v_row.user_id, 'platform.password_reset.lockout', 'platform_admin',
              v_row.user_id::text, '{}'::jsonb, p_client_ip);
    end if;
    return query select
      (case when v_row.attempts + 1 >= 5 then 'locked' else 'invalid' end)::text,
      null::uuid, null::uuid;
    return;
  end if;
  if not exists (
    select 1 from public.platform_admins a where a.user_id = v_row.user_id and a.is_active
  ) then
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  if public.platform_password_reset_held(v_row.user_id) then
    return query select 'held'::text, null::uuid, null::uuid;
    return;
  end if;

  update public.platform_password_reset_codes c set consumed_at = now() where c.id = v_row.id;
  update public.platform_password_reset_codes c
     set consumed_at = now()
   where c.user_id = v_row.user_id and c.id <> v_row.id and c.consumed_at is null;
  return query select 'ok'::text, v_row.user_id,
    public.begin_platform_password_reset_inflight(v_row.user_id);
end;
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

/*
 * يُبطل كل طلبات استعادة كلمة مرور مشرف المنصة المفتوحة بعد أي تغيير لكلمة مروره،
 * ويسجّل حدث 'reset' كي لا يُعاد فتح استهلاك أقدم.
 */
create or replace function public.revoke_platform_password_reset_codes(p_user_id uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if p_user_id is null then
    return;
  end if;
  perform public.lock_password_reset_user('platform', p_user_id);
  insert into public.platform_password_reset_events (kind, account_key)
  values ('reset', p_user_id::text);
  update public.platform_password_reset_codes c
     set consumed_at = now()
   where c.user_id = p_user_id and c.consumed_at is null;
end;
$$;

/*
 * يُنهي كتابة كلمة مرور مشرف المنصة بعد قبول GoTrue لها: يُبطل رموزه المفتوحة ويسجّل
 * حدث 'reset' أولاً، ثم يحرّر حجز هذه المحاولة وحدها، في معاملة واحدة. يعيد true إن كان
 * الحجز ما زال لها.
 *
 * Revocation never depends on the reservation still being ours: a password
 * that changed must close every open code, even when this caller outlived
 * its own reservation.
 */
create or replace function public.finalize_platform_password_reset(
  p_user_id uuid,
  p_attempt_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.revoke_platform_password_reset_codes(p_user_id);
  delete from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return found;
end;
$$;

revoke execute on function public.reserve_platform_password_reset_slot(text, text, text)
  from public, anon, authenticated, company_service;
revoke execute on function public.platform_password_reset_held(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.begin_platform_password_reset_inflight(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.reserve_platform_password_write(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.record_platform_password_reset_ambiguous(uuid, uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.release_platform_password_reset_inflight(uuid, uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.consume_platform_password_reset_code(uuid, text, text)
  from public, anon, authenticated, company_service;
revoke execute on function public.unconsume_platform_password_reset_code(uuid)
  from public, anon, authenticated, company_service;
revoke execute on function public.finalize_platform_password_reset(uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.reserve_platform_password_reset_slot(text, text, text) to service_role;
grant execute on function public.platform_password_reset_held(uuid) to service_role;
grant execute on function public.begin_platform_password_reset_inflight(uuid) to service_role;
grant execute on function public.reserve_platform_password_write(uuid) to service_role;
grant execute on function public.record_platform_password_reset_ambiguous(uuid, uuid) to service_role;
grant execute on function public.release_platform_password_reset_inflight(uuid, uuid) to service_role;
grant execute on function public.consume_platform_password_reset_code(uuid, text, text) to service_role;
grant execute on function public.unconsume_platform_password_reset_code(uuid) to service_role;
grant execute on function public.finalize_platform_password_reset(uuid, uuid) to service_role;
revoke execute on function public.revoke_platform_password_reset_codes(uuid) from public, anon, authenticated;
grant execute on function public.revoke_platform_password_reset_codes(uuid) to service_role;
