-- 348_password_reset_code_verify.sql
--
-- يضيف التحقق الذرّي من رمز استعادة كلمة المرور لمستخدمي الشركة، وتسلسل كل
-- كتابات كلمة المرور لكل مستخدم (قفل المعاملة + حجز «قيد التنفيذ» بمعرّف محاولة
-- وتصريح كتابة)، وفترة الانتظار بعد نتيجة غامضة، والتراجع عن الاستهلاك بعد رفض
-- قاطع (D7).
--
-- Depends on 345 (company tables) and 314 (`password_reset_tokens`).
--
-- Why:
--   - Verification is one statement under a row lock
--     (`consume_password_reset_code`): two concurrent attempts cannot both win,
--     and the 5th wrong code locks the request (spec B5). The lockout audit
--     row is written by that same statement, so the public confirm answer
--     costs the same round trips for a real request and for a decoy; a
--     failed audit write never rolls the lockout back.
--   - D7: every password write of a user (a consume of a code or of the emailed
--     link of migration 350, a signed-in change, a password set by staff or a
--     super admin) first takes a per-user transaction advisory lock, then a
--     `password_reset_inflight` reservation owned by a FRESH attempt id that
--     the call returns. That lock ends when the RPC commits, before the GoTrue
--     update runs; the reservation outlives it, so while it is live every
--     other consume answers 'held' and every other writer is refused.
--   - One GoTrue user, one reservation: the lock key is the auth user id alone,
--     and the hold check also asks the platform side
--     (`platform_password_write_busy`, created by 349 and applied with this
--     file), so a user who is both a company profile and a super admin never
--     has a company write and a platform write in flight at once.
--   - The reservation carries no write permit when it is taken. The permit is
--     issued later, right before the GoTrue call, by
--     `issue_password_write_permit` (350), and only to the attempt that still
--     owns a live reservation; the `auth.users` guard (351) lets one password
--     write of the user through only while that permit is live, and clears it
--     in the same statement.
--   - Release, the ambiguous hold and the finalize of migration 350 all match
--     the attempt id, never the user id or the credential id alone: a slow
--     caller can never free or replace a newer attempt's reservation.
--   - `unconsume_password_reset_code` reopens a request only after a
--     definitive GoTrue refusal, only for the attempt that still owns the
--     live reservation, and only when no 'reset' event for that user was
--     logged since the consume. An ambiguous GoTrue outcome (timeout,
--     network, 5xx) logs an 'ambiguous' event; for two minutes every consume of
--     that user with a valid code or link returns 'held' (a wrong code still
--     reads 'invalid', so the hold is no oracle).
--   - The writer functions accept an explicit company only from
--     `service_role` (the super admin's reset of a company user, which may
--     target a suspended company); `company_service` always works on its own
--     context, and any other caller gets no company.
--
-- Rollback (after 351, 350 and 349 are rolled back):
--   drop function if exists public.unconsume_password_reset_code(uuid, uuid);
--   drop function if exists public.consume_password_reset_code(uuid, text, text);
--   drop function if exists public.record_password_reset_ambiguous(uuid, uuid, uuid);
--   drop function if exists public.release_password_reset_inflight(uuid, uuid, uuid);
--   drop function if exists public.reserve_password_write(uuid, uuid);
--   drop function if exists public.begin_password_reset_inflight(uuid, uuid);
--   drop function if exists public.password_reset_held(uuid, uuid);
--   drop function if exists public.password_reset_scope_company(uuid);
--   drop function if exists public.password_write_permit_ttl();
--   drop function if exists public.password_reset_inflight_ttl();
--   drop function if exists public.try_lock_password_reset_user(uuid);
--   drop function if exists public.lock_password_reset_user(uuid);
--   drop function if exists public.password_reset_user_lock_key(uuid);

------------------------------------------------------------
-- 0. Signatures superseded by earlier drafts of 345-351
------------------------------------------------------------

-- `create or replace` with a new argument list adds an overload instead of
-- replacing the old function, and an old overload with fewer arguments makes
-- calls that rely on defaults ambiguous. A database that ran an earlier draft
-- of these unreleased migrations drops them here, before the new ones exist.
drop function if exists public.lock_password_reset_user(text, uuid);
drop function if exists public.password_reset_held(uuid);
drop function if exists public.release_password_reset_inflight(uuid, uuid);
drop function if exists public.record_password_reset_ambiguous(uuid);
drop function if exists public.record_password_reset_success(uuid);
drop function if exists public.consume_password_reset_code(uuid, text);
drop function if exists public.unconsume_password_reset_code(uuid);

------------------------------------------------------------
-- 1. Per-user serialization, the reservation and the write permit
------------------------------------------------------------

/*
 * يعيد مفتاح القفل الاستشاري لكتابات كلمة مرور مستخدم واحد في GoTrue.
 *
 * The key is the auth user id alone, with no scope: a company profile and a
 * platform admin row can belong to the same GoTrue user and share one
 * password, so the company writers and the platform writers of that user
 * take the same lock. One function, so the blocking and the non-blocking
 * acquire can never drift apart.
 */
create or replace function public.password_reset_user_lock_key(p_user_id uuid)
returns bigint
language sql
immutable
security invoker
set search_path = public
as $$
  select hashtextextended('pwreset:user:' || p_user_id::text, 0);
$$;

/*
 * يقفل كتابات كلمة مرور مستخدم واحد في GoTrue حتى نهاية المعاملة، لتتسلسل كل
 * محاولات الاستهلاك والحجز والتصريح والتراجع والإنهاء له، في الشركة والمنصة معاً.
 */
create or replace function public.lock_password_reset_user(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  select pg_advisory_xact_lock(public.password_reset_user_lock_key(p_user_id));
$$;

/*
 * يحاول أخذ قفل المستخدم نفسه دون انتظار، ويعيد true إن أخذه.
 *
 * For a path whose timing must not tell a real account from a decoy (the
 * code send guard of 350): it never waits, so a request for a real account
 * answers as fast as one for nobody; contention reads as a write in flight.
 */
create or replace function public.try_lock_password_reset_user(p_user_id uuid)
returns boolean
language sql
security invoker
set search_path = public
as $$
  select pg_try_advisory_xact_lock(public.password_reset_user_lock_key(p_user_id));
$$;

/*
 * يعيد مدة صلاحية حجز «قيد التنفيذ» لمستخدم (RESET_INFLIGHT_TTL = 60 ثانية).
 *
 * The reservation must outlive the whole window between the reservation and
 * its finalize: the GoTrue update is capped at 10 s on the caller's side
 * (`PASSWORD_UPDATE_TIMEOUT_MS`), then the finalize runs. 60 s keeps a slow
 * but healthy request covered and still frees the user a minute after a
 * crashed server process.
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
 * يعيد مدة صلاحية تصريح كتابة كلمة المرور (30 ثانية)، وهي أقصر من الحجز.
 *
 * The caller stops waiting for GoTrue after 10 s, but GoTrue may still be
 * writing. The permit is the database-side bound: 30 s after it is issued no
 * write of this attempt can land. Issuing it also pushes the reservation to
 * at least 60 s from that moment, so the reservation always ends after the
 * last moment its own write could still be accepted. A SQL test orders the
 * three: GoTrue timeout < permit < reservation.
 */
create or replace function public.password_write_permit_ttl()
returns interval
language sql
immutable
security invoker
set search_path = public
as $$
  select interval '30 seconds';
$$;

/*
 * يحدّد الشركة التي تعمل عليها دوال كتابة كلمة المرور: سياق الشركة للطلب، أو
 * الشركة المسمّاة صراحةً حين يكون المستدعي `service_role` وحده.
 *
 * `company_service` never chooses: its own context wins (and is null when the
 * company is suspended). Only the super admin's reset of a company user runs
 * as `service_role` and names the company, which may be suspended.
 */
create or replace function public.password_reset_scope_company(p_company_id uuid)
returns uuid
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(
    (select public.current_company_id()),
    case when current_user = 'service_role' then p_company_id end);
$$;

/*
 * يخبر هل المستخدم ممنوع مؤقتاً من بدء كتابة كلمة مرور (D7): كتابة أخرى له قيد
 * التنفيذ، أو انتهت محاولة سابقة بنتيجة غامضة من GoTrue قبل أقل من دقيقتين، في
 * الشركة أو على جانب المنصة للمستخدم نفسه.
 *
 * Every bound here is judged on `clock_timestamp()`, not the transaction
 * start: a call that waited on the user lock must not see a reservation or
 * hold that ended while it waited as still live, nor the reverse. Volatile,
 * like the platform lookups it calls: a stable function reads its caller's
 * snapshot, which may predate the lock, and would miss a reservation
 * committed during the wait.
 * The 2-minute hold is a second line behind the write permit: the permit of
 * an ambiguous attempt is dropped with its reservation, so its late write is
 * refused by the database; the hold only keeps the person from racing a
 * GoTrue call that is still running. The platform half is asked through the
 * definer `platform_password_write_busy` (349), because `company_service`
 * cannot read the platform tables. plpgsql rather than sql: that function is
 * created by the next migration and is resolved only when this one runs.
 */
create or replace function public.password_reset_held(p_user_id uuid, p_company_id uuid default null)
returns boolean
language plpgsql
volatile
security invoker
set search_path = public
as $$
begin
  return exists (
    select 1 from public.password_reset_events e
     where e.company_id = public.password_reset_scope_company(p_company_id)
       and e.kind = 'ambiguous'
       and e.account_key = p_user_id::text
       and e.created_at > clock_timestamp() - interval '2 minutes')
  or exists (
    select 1 from public.password_reset_inflight i
     where i.company_id = public.password_reset_scope_company(p_company_id)
       and i.user_id = p_user_id
       and i.reserved_until > clock_timestamp())
  or public.platform_password_write_busy(p_user_id);
end;
$$;

/*
 * يسجّل حجز «قيد التنفيذ» للمستخدم باسم محاولة جديدة، بلا تصريح كتابة، ويعيد معرّفها.
 *
 * Called only under the user lock, after a held check passed, so any row it
 * overwrites has already expired. The attempt id is new on every call: a
 * code or link reopened after a refusal and consumed again gets a different
 * owner, so the first attempt's delayed release cannot touch the second's.
 * The write permit stays null until `issue_password_write_permit` (350)
 * issues it right before the GoTrue call, so slow preparation (a session
 * sweep, a flag write) can no longer spend it.
 */
create or replace function public.begin_password_reset_inflight(p_company_id uuid, p_user_id uuid)
returns uuid
language sql
security invoker
set search_path = public
as $$
  insert into public.password_reset_inflight
    (company_id, user_id, owner_id, reserved_until, write_permit_until)
  values (p_company_id, p_user_id, gen_random_uuid(),
          clock_timestamp() + public.password_reset_inflight_ttl(), null)
  on conflict (company_id, user_id) do update
    set owner_id = excluded.owner_id,
        reserved_until = excluded.reserved_until,
        write_permit_until = null,
        write_permit_spent_at = null
  returning owner_id;
$$;

/*
 * يحجز كتابة كلمة مرور لمستخدم في الشركة لكل كاتب غير الاستعادة (التغيير بعد الدخول،
 * وتعيين الموظف أو مشرف المنصة لها)، ويعيد معرّف المحاولة أو null إن كان مشغولاً.
 *
 * Busy means another write of the user is in flight or one ended ambiguously
 * less than two minutes ago, in the company or on the platform side; the
 * caller answers `PASSWORD_WRITE_BUSY` and writes nothing. A user without a
 * profile in that company is refused. The caller checks the current password
 * (or the forced-change flag) only after this returns, so the proof is
 * checked while no other write of the user can start.
 */
create or replace function public.reserve_password_write(p_user_id uuid, p_company_id uuid default null)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.password_reset_scope_company(p_company_id);
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  perform public.lock_password_reset_user(p_user_id);
  if not exists (
    select 1 from public.profiles p where p.company_id = v_company and p.id = p_user_id
  ) then
    raise exception 'PASSWORD_WRITE_USER_UNKNOWN' using errcode = '22023';
  end if;
  if public.password_reset_held(p_user_id, v_company) then
    return null;
  end if;
  return public.begin_password_reset_inflight(v_company, p_user_id);
end;
$$;

/*
 * يحرّر حجز «قيد التنفيذ» بعد نتيجة واضحة لم تغيّر كلمة المرور (رفض قاطع، أو فشل قبل
 * الكتابة)، لصاحب المحاولة وحده. يعيد true إن كان الحجز له.
 *
 * Its write permit, if one was issued, goes with it, so a GoTrue write of
 * this attempt can no longer land afterwards.
 */
create or replace function public.release_password_reset_inflight(
  p_user_id uuid,
  p_attempt_id uuid,
  p_company_id uuid default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  delete from public.password_reset_inflight i
   where i.company_id = public.password_reset_scope_company(p_company_id)
     and i.user_id = p_user_id
     and i.owner_id = p_attempt_id;
  return found;
end;
$$;

/*
 * يسجل نتيجة غامضة لتحديث كلمة مرور مستخدم الشركة فتبدأ فترة الانتظار (D7)، لكن فقط
 * إن كان الحجز ما زال لهذه المحاولة. يعيد true إن سُجّل الانتظار.
 *
 * Under the user lock: the attempt's own reservation (and its write permit)
 * is dropped and replaced by the 2-minute hold. When the reservation already
 * belongs to a newer attempt, nothing is touched, so this caller never
 * deletes a newer lease or puts an unrelated hold on it. A lease the attempt
 * still names gets the hold even when it already expired: a GoTrue request
 * the app stopped waiting for may still land, and nothing replaced it, so the
 * hold is the only fence against it. The answer is informational only: the
 * caller signs out sessions after every ambiguous write (fail closed).
 */
create or replace function public.record_password_reset_ambiguous(
  p_user_id uuid,
  p_attempt_id uuid,
  p_company_id uuid default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.password_reset_scope_company(p_company_id);
begin
  if v_company is null then
    return false;
  end if;
  perform public.lock_password_reset_user(p_user_id);
  delete from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id;
  if not found then
    return false;
  end if;
  -- Stamped after the lock, on the clock the hold readers use: the default
  -- `now()` is the transaction start, which may be before the lock wait.
  insert into public.password_reset_events (company_id, kind, account_key, created_at)
  values (v_company, 'ambiguous', p_user_id::text, clock_timestamp());
  return true;
end;
$$;

------------------------------------------------------------
-- 2. Atomic verify (B5) and the D7 compensation
------------------------------------------------------------

/*
 * يتحقق من رمز طلب الاستعادة ذرّياً: يقفل المستخدم ثم الصف، يرفض المستهلك والمقفل
 * والمنتهي، ويزيد المحاولات عند الخطأ ويقفل الطلب عند الخطأ الخامس (ويدقّق القفل
 * في العبارة نفسها)، وعند النجاح يستهلكه ويُبطل بقية رموز المستخدم وروابطه المفتوحة
 * ويحجز الكتابة باسم محاولة جديدة ويعيد معرّفي المستخدم والمحاولة.
 *
 * Status: 'ok' | 'invalid' | 'locked' | 'expired' | 'consumed' | 'held'. A row of
 * another company is invisible under RLS and reads as 'invalid', exactly like
 * an unknown id. A decoy row has no `code_hash` or user, so it can only fail.
 * The user lock is taken before the row lock, the order every function here
 * uses, so two of them can never deadlock. The D7 hold is checked only once
 * the code matched: answering 'held' to any guess would tell a caller holding
 * nothing but a request id that a real account sits behind it, while a decoy
 * row can never be held. A matching code of a user no longer active in this
 * company reads 'invalid'. The lockout audit is written here rather than by
 * the caller, so a real request costs no extra round trip over a decoy, and
 * in its own subtransaction, so a failed audit write keeps the lockout
 * (`write_audit` is granted to `company_service` by migrations 330 and 341).
 */
create or replace function public.consume_password_reset_code(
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
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_codes%rowtype;
begin
  select c.user_id into v_user
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company;
  if v_user is not null then
    perform public.lock_password_reset_user(v_user);
  end if;

  select * into v_row
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company
   for update;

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
  -- clock_timestamp(), not now(): a call that waited on the user lock must
  -- not accept a code that expired during the wait.
  if v_row.expires_at is null or v_row.expires_at <= clock_timestamp() then
    return query select 'expired'::text, null::uuid, null::uuid;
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
    -- The row was not locked above, so this is the one attempt that locks it.
    -- The audit runs in its own subtransaction: if it raises, only the audit
    -- row is lost (a fixed warning code), never the lockout above.
    if v_row.attempts + 1 >= 5 and v_row.user_id is not null then
      begin
        perform public.write_audit(
          'auth.password_reset.lockout', 'user', v_row.user_id, null,
          jsonb_build_object('client_ip', p_client_ip));
      exception when others then
        raise warning 'PASSWORD_RESET_LOCKOUT_AUDIT_FAILED';
      end;
    end if;
    return query select
      (case when v_row.attempts + 1 >= 5 then 'locked' else 'invalid' end)::text,
      null::uuid, null::uuid;
    return;
  end if;
  -- Eligibility is rechecked at consume, not only at request time: an account
  -- deactivated (or moved out of this company) since the code was sent must not
  -- reset its password. It reads like any refused code, without an attempt.
  if not exists (
    select 1 from public.profiles p
     where p.company_id = v_company and p.id = v_row.user_id and p.is_active
  ) then
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  if public.password_reset_held(v_row.user_id) then
    return query select 'held'::text, null::uuid, null::uuid;
    return;
  end if;

  -- Stamped after the lock, on the clock the 'reset' events use: `now()` is
  -- the transaction start, so a consume that waited behind a reset would be
  -- stamped before it and its own reopen refused.
  update public.password_reset_codes c set consumed_at = clock_timestamp() where c.id = v_row.id;
  update public.password_reset_codes c
     set consumed_at = clock_timestamp()
   where c.company_id = v_row.company_id and c.user_id = v_row.user_id
     and c.id <> v_row.id and c.consumed_at is null;
  update public.password_reset_tokens t
     set used_at = clock_timestamp()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  return query select 'ok'::text, v_row.user_id,
    public.begin_password_reset_inflight(v_company, v_row.user_id);
end;
$$;

/*
 * يعيد فتح طلب استُهلك للتو حين يرفض GoTrue كلمة المرور الجديدة رفضاً قاطعاً،
 * ليحاول المستخدم ثانية داخل مدة الصلاحية (D7)، للمحاولة التي ما زالت تملك الحجز
 * الحيّ وحدها. يعيد true إن أُعيد الفتح.
 *
 * Refused when the row is not consumed, is locked, when the attempt no longer
 * owns a live reservation of the user, or when any reset of the same user
 * succeeded since this consume. The ownership check stops a delayed
 * callback: once its reservation expired and a newer attempt took over
 * (whose write may already have committed while its answer was lost),
 * reopening would hand out a working credential for a password that may have
 * changed. The permit must also be unspent: the write guard of 351 stamps
 * `write_permit_spent_at` when a password write lands, so a spent permit after a rejection means
 * an older attempt's late write used it and the password may have changed.
 * Only this row reopens; the requests and links its consume invalidated stay
 * closed. The caller releases the reservation afterwards.
 * The ownership check locks the reservation row, so a password write that
 * spends the permit at the same time waits for this transaction and the
 * reopen sees the spend instead of racing it.
 */
create or replace function public.unconsume_password_reset_code(p_id uuid, p_attempt_id uuid)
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
  perform public.lock_password_reset_user(v_user);

  select * into v_row
    from public.password_reset_codes c
   where c.id = p_id and c.company_id = v_company
   for update;
  if v_row.consumed_at is null or v_row.locked_at is not null then
    return false;
  end if;
  perform 1
    from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = v_user
     and i.owner_id = p_attempt_id and i.reserved_until > clock_timestamp()
     and i.write_permit_spent_at is null
   for update;
  if not found then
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

revoke execute on function public.password_reset_user_lock_key(uuid) from public, anon, authenticated;
grant execute on function public.password_reset_user_lock_key(uuid) to company_service, service_role;
revoke execute on function public.lock_password_reset_user(uuid) from public, anon, authenticated;
grant execute on function public.lock_password_reset_user(uuid) to company_service, service_role;
revoke execute on function public.try_lock_password_reset_user(uuid) from public, anon, authenticated;
grant execute on function public.try_lock_password_reset_user(uuid) to company_service, service_role;
revoke execute on function public.password_reset_inflight_ttl() from public, anon, authenticated;
grant execute on function public.password_reset_inflight_ttl() to company_service, service_role;
revoke execute on function public.password_write_permit_ttl() from public, anon, authenticated;
grant execute on function public.password_write_permit_ttl() to company_service, service_role;
revoke execute on function public.password_reset_scope_company(uuid) from public, anon, authenticated;
grant execute on function public.password_reset_scope_company(uuid) to company_service, service_role;

revoke execute on function public.begin_password_reset_inflight(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.reserve_password_write(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.release_password_reset_inflight(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.password_reset_held(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.record_password_reset_ambiguous(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.consume_password_reset_code(uuid, text, text) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_code(uuid, uuid) from public, anon, authenticated;
grant execute on function public.begin_password_reset_inflight(uuid, uuid) to company_service, service_role;
grant execute on function public.reserve_password_write(uuid, uuid) to company_service, service_role;
grant execute on function public.release_password_reset_inflight(uuid, uuid, uuid) to company_service, service_role;
grant execute on function public.password_reset_held(uuid, uuid) to company_service, service_role;
grant execute on function public.record_password_reset_ambiguous(uuid, uuid, uuid) to company_service, service_role;
grant execute on function public.consume_password_reset_code(uuid, text, text) to company_service;
grant execute on function public.unconsume_password_reset_code(uuid, uuid) to company_service;
