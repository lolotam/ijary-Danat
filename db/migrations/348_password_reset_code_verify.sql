-- 348_password_reset_code_verify.sql
--
-- يضيف التحقق الذرّي من رمز استعادة كلمة المرور لمستخدمي الشركة، وتسلسل
-- محاولات الاستعادة لكل مستخدم (قفل المعاملة + حجز «قيد التنفيذ»)، وفترة
-- الانتظار بعد نتيجة غامضة، والتراجع عن الاستهلاك بعد رفض قاطع (D7).
--
-- Depends on 345 (company tables) and 314 (`password_reset_tokens`).
--
-- Why:
--   - Verification is one statement under a row lock
--     (`consume_password_reset_code`): two concurrent attempts cannot both win,
--     and the 5th wrong code locks the request (spec B5).
--   - D7: every consume (code, or the emailed link token of migration 350)
--     first takes a per-user transaction advisory lock, then invalidates the
--     user's other open codes and link tokens. That lock ends when the consume
--     RPC commits, before the GoTrue password update runs, so a successful
--     consume also writes a `password_reset_inflight` reservation: while it is
--     live every other consume of that user answers 'held', so a request
--     created and delivered during the update cannot race it. The caller
--     releases it on a clean outcome; an ambiguous outcome replaces it with
--     the 2-minute hold; it expires on its own after
--     `password_reset_inflight_ttl()` if the process died in between.
--   - `unconsume_password_reset_code` reopens a request only after a
--     definitive GoTrue refusal, and only when no 'reset' event for that user
--     was logged since the consume. An ambiguous GoTrue outcome (timeout,
--     network, 5xx) logs an 'ambiguous' event; for two minutes every consume of
--     that user with a valid code or link returns 'held', so a late commit of
--     the earlier update cannot land after a newer reset (a wrong code still
--     reads 'invalid', so the hold is no oracle).
--
-- Rollback (after 350 and 349 are rolled back):
--   drop function if exists public.unconsume_password_reset_code(uuid);
--   drop function if exists public.consume_password_reset_code(uuid, text);
--   drop function if exists public.release_password_reset_inflight(uuid, uuid);
--   drop function if exists public.begin_password_reset_inflight(uuid, uuid);
--   drop function if exists public.record_password_reset_success(uuid);
--   drop function if exists public.record_password_reset_ambiguous(uuid);
--   drop function if exists public.password_reset_held(uuid);
--   drop function if exists public.password_reset_inflight_ttl();
--   drop function if exists public.lock_password_reset_user(text, uuid);

------------------------------------------------------------
-- 1. Per-user serialization and the in-flight reservation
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
 * يعيد مدة صلاحية حجز «استعادة قيد التنفيذ» لمستخدم (RESET_INFLIGHT_TTL = 60 ثانية).
 *
 * The reservation must outlive the whole window between the consume and its
 * release: the GoTrue update is capped at 10 s (`PASSWORD_UPDATE_TIMEOUT_MS`),
 * then the success record and the release run. 60 s is six times that cap, so
 * a slow but healthy request never loses its reservation mid-flight, and still
 * short enough that a crashed server process keeps the user waiting only a
 * minute. A SQL test ties it to the TypeScript timeout.
 */
create or replace function public.password_reset_inflight_ttl()
returns interval
language sql
immutable
security invoker
set search_path = public
as $$
  select interval '60 seconds';
$$;

/*
 * يسجّل حجز «استعادة قيد التنفيذ» للمستخدم باسم الطلب أو الرابط الذي استُهلك للتو.
 *
 * Called only by the consume functions, after their held check passed, so any
 * row it overwrites has already expired.
 */
create or replace function public.begin_password_reset_inflight(p_user_id uuid, p_owner_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.password_reset_inflight (company_id, user_id, owner_id, reserved_until)
  values ((select public.current_company_id()), p_user_id, p_owner_id,
          now() + public.password_reset_inflight_ttl())
  on conflict (company_id, user_id) do update
    set owner_id = excluded.owner_id, reserved_until = excluded.reserved_until;
$$;

/*
 * يحرّر حجز «استعادة قيد التنفيذ» بعد نتيجة واضحة (نجاح، أو رفض قاطع مع التراجع).
 *
 * Only the owner that took the reservation can release it, so a caller that
 * outlived its own reservation can never free a newer recovery's.
 */
create or replace function public.release_password_reset_inflight(p_user_id uuid, p_owner_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  delete from public.password_reset_inflight i
   where i.company_id = (select public.current_company_id())
     and i.user_id = p_user_id
     and i.owner_id = p_owner_id;
$$;

/*
 * يخبر هل المستخدم ممنوع مؤقتاً من استهلاك رمز أو رابط داخل الشركة (D7): استعادة
 * أخرى له قيد التنفيذ، أو انتهت محاولة سابقة بنتيجة غامضة من GoTrue قبل أقل من دقيقتين.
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
       and e.created_at > now() - interval '2 minutes')
  or exists (
    select 1 from public.password_reset_inflight i
     where i.company_id = (select public.current_company_id())
       and i.user_id = p_user_id
       and i.reserved_until > now());
$$;

/*
 * يسجل نتيجة غامضة لتحديث كلمة مرور مستخدم الشركة، فتبدأ فترة الانتظار (D7).
 *
 * The 2-minute hold is longer than the in-flight reservation and covers the
 * same consumes, so the reservation is dropped here and the hold takes over.
 */
create or replace function public.record_password_reset_ambiguous(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.password_reset_events (company_id, kind, account_key)
  values ((select public.current_company_id()), 'ambiguous', p_user_id::text);
  delete from public.password_reset_inflight i
   where i.company_id = (select public.current_company_id()) and i.user_id = p_user_id;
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

------------------------------------------------------------
-- 2. Atomic verify (B5) and the D7 compensation
------------------------------------------------------------

/*
 * يتحقق من رمز طلب الاستعادة ذرّياً: يقفل المستخدم ثم الصف، يرفض المستهلك والمقفل
 * والمنتهي، ويزيد المحاولات عند الخطأ ويقفل الطلب عند الخطأ الخامس، وعند النجاح
 * يستهلكه ويُبطل بقية رموز المستخدم وروابطه المفتوحة ويحجز الاستعادة قيد التنفيذ
 * ويعيد معرّف المستخدم.
 *
 * Status: 'ok' | 'invalid' | 'locked' | 'expired' | 'consumed' | 'held'. A row of
 * another company is invisible under RLS and reads as 'invalid', exactly like
 * an unknown id. A decoy row has no `code_hash` or user, so it can only fail.
 * The user lock is taken before the row lock, the order every function here
 * uses, so two of them can never deadlock. The D7 hold is checked only once
 * the code matched: answering 'held' to any guess would tell a caller holding
 * nothing but a request id that a real account sits behind it, while a decoy
 * row can never be held. The reservation is owned by this request id. A
 * matching code of a user no longer active in this company reads 'invalid'.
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

  -- `is distinct from`, not `<>`: a null presented hash must never compare as
  -- "not different" and slip through to the consume.
  if v_row.code_hash is null or v_row.user_id is null or p_code_hash is null
     or v_row.code_hash is distinct from p_code_hash then
    update public.password_reset_codes c
       set attempts = c.attempts + 1,
           locked_at = case when c.attempts + 1 >= 5 then now() else null end
     where c.id = v_row.id;
    return query select
      (case when v_row.attempts + 1 >= 5 then 'locked' else 'invalid' end)::text,
      null::uuid;
    return;
  end if;
  -- Eligibility is rechecked at consume, not only at request time: an account
  -- deactivated (or moved out of this company) since the code was sent must not
  -- reset its password. It reads like any refused code, without an attempt.
  if not exists (
    select 1 from public.profiles p
     where p.company_id = v_company and p.id = v_row.user_id and p.is_active
  ) then
    return query select 'invalid'::text, null::uuid;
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
  perform public.begin_password_reset_inflight(v_row.user_id, v_row.id);
  return query select 'ok'::text, v_row.user_id;
end;
$$;

/*
 * يعيد فتح طلب استُهلك للتو حين يرفض GoTrue كلمة المرور الجديدة رفضاً قاطعاً،
 * ليحاول المستخدم ثانية داخل مدة الصلاحية (D7). يعيد true إن أُعيد الفتح.
 *
 * Refused when the row is not consumed, is locked, or when any reset of the
 * same user succeeded since this consume: reopening then would hand out a
 * working credential after the password already changed. Only this row
 * reopens; the requests and links its consume invalidated stay closed. The
 * caller releases the in-flight reservation separately, after this returns.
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

revoke execute on function public.lock_password_reset_user(text, uuid) from public, anon, authenticated;
grant execute on function public.lock_password_reset_user(text, uuid) to company_service, service_role;
revoke execute on function public.password_reset_inflight_ttl() from public, anon, authenticated;
grant execute on function public.password_reset_inflight_ttl() to company_service, service_role;

revoke execute on function public.begin_password_reset_inflight(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.release_password_reset_inflight(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.password_reset_held(uuid) from public, anon, authenticated;
revoke execute on function public.record_password_reset_ambiguous(uuid) from public, anon, authenticated;
revoke execute on function public.record_password_reset_success(uuid) from public, anon, authenticated;
revoke execute on function public.consume_password_reset_code(uuid, text) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_code(uuid) from public, anon, authenticated;
grant execute on function public.begin_password_reset_inflight(uuid, uuid) to company_service;
grant execute on function public.release_password_reset_inflight(uuid, uuid) to company_service;
grant execute on function public.password_reset_held(uuid) to company_service;
grant execute on function public.record_password_reset_ambiguous(uuid) to company_service;
grant execute on function public.record_password_reset_success(uuid) to company_service;
grant execute on function public.consume_password_reset_code(uuid, text) to company_service;
grant execute on function public.unconsume_password_reset_code(uuid) to company_service;
