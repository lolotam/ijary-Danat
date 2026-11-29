-- 349_platform_password_reset_codes.sql
--
-- يضيف استعادة كلمة مرور مشرف المنصة برمز من 6 أرقام على جداول المنصة وحدها:
-- طلبات الرموز، وسجل الأحداث لحدود المعدل، وحجز «قيد التنفيذ» مع تصريح الكتابة،
-- ودوال الحجز والتحقق الذرّي وفترة الانتظار والتراجع والإنهاء، بنفس قواعد الشركة
-- (345، 348، 350، 351).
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
--     by a fresh attempt id; the write permit that the `auth.users` guard
--     (351) consumes is issued later, right before the GoTrue call
--     (`issue_platform_password_write_permit`, 350). Release, the ambiguous
--     hold, the reopen and the finalize match that attempt id.
--   - One GoTrue user, one reservation across both scopes: the platform
--     functions take the same per-user lock as the company ones, the platform
--     hold check also reads the company reservations and holds of the user,
--     and the definer `platform_password_write_busy` gives the company side
--     the reverse answer without opening the platform tables to it.
--
-- Rollback (after 351 and 350, before 348):
--   drop function if exists public.finalize_platform_password_reset(uuid, uuid);
--   drop function if exists public.revoke_platform_password_reset_codes(uuid);
--   drop function if exists public.close_open_platform_password_reset_codes(uuid);
--   drop function if exists public.unconsume_platform_password_reset_code(uuid, uuid);
--   drop function if exists public.consume_platform_password_reset_code(uuid, text, text);
--   drop function if exists public.release_platform_password_reset_inflight(uuid, uuid);
--   drop function if exists public.record_platform_password_reset_ambiguous(uuid, uuid);
--   drop function if exists public.reserve_platform_password_write(uuid);
--   drop function if exists public.begin_platform_password_reset_inflight(uuid);
--   drop function if exists public.platform_password_reset_held(uuid);
--   drop function if exists public.platform_password_write_busy(uuid);
--   drop function if exists public.password_reset_caller_owns_user(uuid);
--   drop function if exists public.reserve_platform_password_reset_slot(text, text, text);
--   drop table if exists public.platform_password_reset_inflight;
--   drop table if exists public.platform_password_reset_events;
--   drop table if exists public.platform_password_reset_codes;

------------------------------------------------------------
-- 0. Signatures superseded by earlier drafts (see 348, section 0)
------------------------------------------------------------

drop function if exists public.consume_platform_password_reset_code(uuid, text);
drop function if exists public.unconsume_platform_password_reset_code(uuid);
drop function if exists public.record_platform_password_reset_ambiguous(uuid);
drop function if exists public.record_platform_password_reset_success(uuid);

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
  -- The password write permit of this attempt: null when the attempt
  -- reserves, issued right before the GoTrue call (350); one password write
  -- of the user may land while it is live (351 guard). Null once used.
  write_permit_until timestamptz,
  -- When the guard (351) spent this attempt's permit; see the company table.
  write_permit_spent_at timestamptz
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
 * يخبر هل يجوز للمستدعي أن يمسّ بيانات المنصة لمستخدم GoTrue: `service_role` دائماً،
 * وأي دور آخر فقط إن كان المستخدم ملفاً في شركة سياقه.
 *
 * Read by the two definer functions below, which `company_service` may call:
 * without it a company context could probe or close the recovery state of a
 * super admin, or of another company's user. The caller's role comes from the
 * `role` setting, which a definer function does not change (unlike
 * `current_user`), exactly as `current_company_id()` reads it. Granted to no
 * API role: only those definer functions run it, as their owner.
 */
create or replace function public.password_reset_caller_owns_user(p_user_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select current_setting('role', true) = 'service_role'
      or exists (
        select 1 from public.profiles p
         where p.id = p_user_id
           and p.company_id = (select public.current_company_id()));
$$;

/*
 * يخبر جانبَ الشركة هل لمستخدم GoTrue من ملفات شركته كتابة كلمة مرور قيد التنفيذ أو
 * فترة انتظار على جانب المنصة، دون أن يفتح له جداول المنصة.
 *
 * Security definer because `company_service` has no rights on the platform
 * tables; the owner bypasses their forced RLS. It returns one boolean for
 * one user id and reads no other column. A company context gets false for a
 * user who is not a profile of its own company (a super admin only, or
 * another company's user), so it can probe no one else's state; its own
 * profile who is also a super admin still reads the platform side, which is
 * what keeps one reservation per GoTrue user. Bounds are judged on
 * `clock_timestamp()`, and it is volatile so it reads a snapshot taken after
 * its caller's user lock, never one from before it (as is
 * `platform_password_reset_held` below). Executable by `company_service` and
 * `service_role` only.
 */
create or replace function public.platform_password_write_busy(p_user_id uuid)
returns boolean
language sql
volatile
security definer
set search_path = public, pg_temp
as $$
  select public.password_reset_caller_owns_user(p_user_id) and (
    exists (
      select 1 from public.platform_password_reset_events e
       where e.kind = 'ambiguous'
         and e.account_key = p_user_id::text
         and e.created_at > clock_timestamp() - interval '2 minutes')
    or exists (
      select 1 from public.platform_password_reset_inflight i
       where i.user_id = p_user_id and i.reserved_until > clock_timestamp()));
$$;

/*
 * يخبر هل مشرف المنصة ممنوع مؤقتاً من بدء كتابة كلمة مرور (D7): كتابة أخرى له قيد
 * التنفيذ، أو نتيجة غامضة من GoTrue قبل أقل من دقيقتين، على جانب المنصة أو في
 * الشركة التي قد يكون المستخدم نفسه عضواً فيها.
 *
 * Runs as `service_role`, which reads the company tables directly; a user id
 * belongs to at most one company, so no company filter is needed.
 */
create or replace function public.platform_password_reset_held(p_user_id uuid)
returns boolean
language sql
volatile
security invoker
set search_path = public
as $$
  select public.platform_password_write_busy(p_user_id)
  or exists (
    select 1 from public.password_reset_events e
     where e.kind = 'ambiguous'
       and e.account_key = p_user_id::text
       and e.created_at > clock_timestamp() - interval '2 minutes')
  or exists (
    select 1 from public.password_reset_inflight i
     where i.user_id = p_user_id and i.reserved_until > clock_timestamp());
$$;

/*
 * يسجّل حجز «قيد التنفيذ» لمشرف المنصة باسم محاولة جديدة، بلا تصريح كتابة، ويعيد معرّفها.
 *
 * Called only under the user lock after a held check passed, so any row it
 * overwrites has already expired. The permit is issued later, right before
 * the GoTrue call (`issue_platform_password_write_permit`, 350).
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
          clock_timestamp() + public.password_reset_inflight_ttl(), null)
  on conflict on constraint platform_password_reset_inflight_pkey do update
    set owner_id = excluded.owner_id,
        reserved_until = excluded.reserved_until,
        write_permit_until = null,
        write_permit_spent_at = null
  returning owner_id;
$$;

/*
 * يحجز كتابة كلمة مرور مشرف المنصة بعد الدخول (تغييرها من صفحة الحساب)، ويعيد معرّف
 * المحاولة أو null إن كانت كتابة أخرى له قيد التنفيذ أو في فترة الانتظار، هنا أو في
 * الشركة.
 *
 * The caller verifies the current password only after this returns, and
 * releases the reservation when the proof fails. Only an active super admin
 * may reserve, as the consume requires.
 */
create or replace function public.reserve_platform_password_write(p_user_id uuid)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.lock_password_reset_user(p_user_id);
  if not exists (
    select 1 from public.platform_admins a where a.user_id = p_user_id and a.is_active
  ) then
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
 * A reservation that already belongs to a newer attempt is left untouched;
 * one the attempt still names gets the hold even when it already expired, so
 * a delayed GoTrue request stays fenced. The answer is informational only:
 * the caller signs out sessions after every ambiguous write (fail closed).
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
  perform public.lock_password_reset_user(p_user_id);
  delete from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  if not found then
    return false;
  end if;
  -- Stamped after the lock, on the clock the hold readers use.
  insert into public.platform_password_reset_events (kind, account_key, created_at)
  values ('ambiguous', p_user_id::text, clock_timestamp());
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
 * 'invalid', without counting an attempt. The lockout audit is written in
 * its own subtransaction, so a failed audit insert keeps the lockout.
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
    perform public.lock_password_reset_user(v_user);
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
  -- clock_timestamp(): a call that waited on the user lock must not accept a
  -- code that expired during the wait.
  if v_row.expires_at is null or v_row.expires_at <= clock_timestamp() then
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
    -- Its own subtransaction: a failed audit insert never undoes the lockout.
    if v_row.attempts + 1 >= 5 and v_row.user_id is not null then
      begin
        insert into public.platform_audit_log (actor_id, action, entity, entity_id, after, ip)
        values (v_row.user_id, 'platform.password_reset.lockout', 'platform_admin',
                v_row.user_id::text, '{}'::jsonb, p_client_ip);
      exception when others then
        raise warning 'PASSWORD_RESET_LOCKOUT_AUDIT_FAILED';
      end;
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

  -- Stamped after the lock, on the clock the 'reset' events use.
  update public.platform_password_reset_codes c set consumed_at = clock_timestamp()
   where c.id = v_row.id;
  update public.platform_password_reset_codes c
     set consumed_at = clock_timestamp()
   where c.user_id = v_row.user_id and c.id <> v_row.id and c.consumed_at is null;
  return query select 'ok'::text, v_row.user_id,
    public.begin_platform_password_reset_inflight(v_row.user_id);
end;
$$;

/*
 * يعيد فتح طلب استعادة مشرف المنصة بعد رفض قاطع من GoTrue، بنفس شروط الشركة: للمحاولة
 * التي ما زالت تملك الحجز الحيّ وتصريحها لم يُصرف وحدها.
 *
 * The ownership check locks the reservation row, so a password write that
 * spends the permit at the same time waits for this transaction and the
 * reopen sees the spend instead of racing it.
 */
create or replace function public.unconsume_platform_password_reset_code(
  p_id uuid,
  p_attempt_id uuid
)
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
  perform public.lock_password_reset_user(v_user);

  select * into v_row from public.platform_password_reset_codes c where c.id = p_id for update;
  if v_row.consumed_at is null or v_row.locked_at is not null then
    return false;
  end if;
  perform 1
    from public.platform_password_reset_inflight i
   where i.user_id = v_user and i.owner_id = p_attempt_id
     and i.reserved_until > clock_timestamp() and i.write_permit_spent_at is null
   for update;
  if not found then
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
 * يُغلق طلبات استعادة كلمة مرور مستخدم GoTrue المفتوحة على جانب المنصة، دون حدث.
 *
 * Called right before a password write of the user, from either scope (the
 * permit functions of 350), so a recovery code issued before the change dies
 * even if the write's answer is lost or its finalize never runs. Security
 * definer because a company writer of a user who is also a super admin runs
 * as `company_service`, which has no rights on the platform tables; it only
 * closes that one user's open codes, and for a company context only when the
 * user is a profile of its own company (`password_reset_caller_owns_user`),
 * so it can never close a super admin's or another company's codes.
 * Executable by `company_service` and `service_role` only.
 */
create or replace function public.close_open_platform_password_reset_codes(p_user_id uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.platform_password_reset_codes c
     set consumed_at = clock_timestamp()
   where c.user_id = p_user_id and c.consumed_at is null
     and public.password_reset_caller_owns_user(p_user_id);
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
  perform public.lock_password_reset_user(p_user_id);
  insert into public.platform_password_reset_events (kind, account_key, created_at)
  values ('reset', p_user_id::text, clock_timestamp());
  perform public.close_open_platform_password_reset_codes(p_user_id);
end;
$$;

/*
 * يُنهي كتابة كلمة مرور مشرف المنصة بعد قبول GoTrue لها: يحذف صف حجز هذه المحاولة، وما
 * دام الحجز لها وحيّاً يسجّل حدث 'reset'. يعيد true إن كان الحجز لها وحيّاً.
 *
 * Ownership is the owner id AND a live lease, judged under the user lock on
 * `clock_timestamp()`: an expired lease is no longer this attempt's, even
 * when no newer attempt replaced it. Nothing else is closed here. Every
 * credential open at permit time was closed by the permit (350); while the
 * lease is live no link can be born and no code can get a usable hash
 * (350 guards); so whatever is open at finalize was requested after this
 * write and must survive. A stale finalize (lease lost or expired) logs no
 * 'reset' event either: stamped this late, it would postdate a newer
 * attempt's consume and block that attempt's reopen after a definitive
 * refusal, while every consume it could have protected was closed by the
 * permit already. Its own expired row is still deleted.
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
declare
  v_live boolean;
begin
  perform public.lock_password_reset_user(p_user_id);
  delete from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id
  returning i.reserved_until > clock_timestamp() into v_live;
  if not coalesce(v_live, false) then
    return false;
  end if;
  insert into public.platform_password_reset_events (kind, account_key, created_at)
  values ('reset', p_user_id::text, clock_timestamp());
  return true;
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
revoke execute on function public.unconsume_platform_password_reset_code(uuid, uuid)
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
grant execute on function public.unconsume_platform_password_reset_code(uuid, uuid) to service_role;
grant execute on function public.finalize_platform_password_reset(uuid, uuid) to service_role;
revoke execute on function public.revoke_platform_password_reset_codes(uuid) from public, anon, authenticated;
grant execute on function public.revoke_platform_password_reset_codes(uuid) to service_role;
revoke execute on function public.password_reset_caller_owns_user(uuid)
  from public, anon, authenticated, company_service, service_role;
revoke execute on function public.platform_password_write_busy(uuid) from public, anon, authenticated;
grant execute on function public.platform_password_write_busy(uuid) to company_service, service_role;
revoke execute on function public.close_open_platform_password_reset_codes(uuid)
  from public, anon, authenticated;
grant execute on function public.close_open_platform_password_reset_codes(uuid)
  to company_service, service_role;
