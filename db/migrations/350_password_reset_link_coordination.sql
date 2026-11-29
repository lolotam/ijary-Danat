-- 350_password_reset_link_coordination.sql
--
-- يربط استعادة كلمة المرور بالرابط المرسل بالبريد (جدول 314) بتسلسل الرمز: استهلاك
-- الرابط ذرّياً تحت قفل المستخدم نفسه مع حجز «قيد التنفيذ»، والتراجع عنه بعد رفض
-- قاطع من GoTrue، والإنهاء بعد النجاح؛ ويضيف تصريح الكتابة المتأخر الذي يصدر قبيل
-- استدعاء GoTrue مباشرة ويُغلق بيانات الاستعادة المفتوحة (D6/D7).
--
-- Depends on 314 (`password_reset_tokens`), 345 (`password_reset_codes`,
-- `password_reset_inflight`), 348 (lock, hold and reservation helpers) and
-- 349 (`platform_password_reset_inflight`,
-- `close_open_platform_password_reset_codes`). The `auth.users` guard that
-- enforces the permit is migration 351, applied while no app instance runs,
-- before the new bundle starts; nothing here changes how a release that does
-- not call it behaves.
--
-- Why:
--   - D6/D7: the link and the code are two credentials for one recovery. The
--     link consume takes the same per-user lock and reservation as the code
--     consume, so two recoveries of one user never both reach the GoTrue update.
--   - A definitive GoTrue refusal (password policy) must not burn the link the
--     person just used: `unconsume_password_reset_token` reopens that one link
--     by compare-and-set on the `used_at` its consume wrote, only for the
--     attempt that still owns the live reservation, and only when no reset of
--     the user succeeded since.
--   - The write permit is issued late (`issue_password_write_permit`,
--     `issue_platform_password_write_permit`): right before the GoTrue call,
--     after the caller's preparation, and only to the attempt that still owns
--     a live reservation. Issuing it also closes every open recovery link and
--     code of the user, in both scopes, so a credential issued before the
--     change dies even when GoTrue's answer is lost or the finalize fails.
--   - After GoTrue accepts a password, `finalize_password_reset` deletes its
--     own attempt's reservation row and, only while that lease was still its
--     own and live, logs the 'reset' event and, for a recovery, clears the
--     forced-change flag, in one transaction: an older recovery can never
--     clear the flag a newer super admin reset of the same account just set,
--     nor log a late 'reset' that blocks a newer attempt's reopen.
--   - Residual case, by design: GoTrue writes carry no attempt id, so the
--     guard of 351 can only match a write to the user's one live permit, not
--     to the request that sent it. A GoTrue request delayed past its own
--     permit's 30 s can still land on a NEWER attempt's permit if that permit
--     is live at the same moment. The newer attempt's own write then fails
--     and reads ambiguous (hold, no credential reopened); a reset that
--     completed is never overwritten, and the older write had already been
--     reported as failed or ambiguous to its own caller.
--   - No usable recovery credential can be born while a write of its user is
--     in flight (a live reservation in either scope). A link carries its
--     token from the insert, so `guard_password_reset_link` refuses the
--     insert, under the user lock. A code request is only a row until a send
--     writes its hash, so the request itself stays real (identify keeps
--     showing the real channels) and `guard_password_reset_code` refuses the
--     hash write instead: the send answers the same silent acknowledgement,
--     the request stays pending, and a resend once the write is clear
--     delivers. That guard never waits on the user lock (a real account must
--     answer as fast as a decoy) and reads contention as a write in flight.
--     Both guards first check that a company row's user is a profile of the
--     row's company, so a row the foreign key will reject never reveals a
--     reservation. With them the permit's close is complete, and the
--     finalize closes nothing: what is open then was requested after the
--     write.
--
-- Rollback (after 351):
--   drop trigger if exists guard_password_reset_link on public.password_reset_tokens;
--   drop trigger if exists guard_password_reset_code on public.password_reset_codes;
--   drop trigger if exists guard_password_reset_code on public.platform_password_reset_codes;
--   drop function if exists public.guard_password_reset_code();
--   drop function if exists public.guard_password_reset_link();
--   drop function if exists public.password_write_in_flight(uuid);
--   drop function if exists public.finalize_password_reset(uuid, uuid, uuid, boolean);
--   drop function if exists public.issue_platform_password_write_permit(uuid, uuid);
--   drop function if exists public.issue_password_write_permit(uuid, uuid, uuid, boolean);
--   drop function if exists public.revoke_password_reset_credentials(uuid, uuid);
--   drop function if exists public.close_open_password_reset_credentials(uuid, uuid);
--   drop function if exists public.unconsume_password_reset_token(uuid, uuid);
--   drop function if exists public.consume_password_reset_token(text);

-- An earlier draft of this file created the `auth.users` guard trigger; 351
-- owns it now. Dropping it here keeps a database that ran that draft from
-- enforcing the permit before 351 (README cutover order).
drop trigger if exists guard_password_write on auth.users;

-- Signatures superseded by earlier drafts (see 348, section 0).
drop function if exists public.unconsume_password_reset_token(uuid);
drop function if exists public.revoke_password_reset_credentials(uuid);
drop function if exists public.finalize_password_reset(uuid, uuid, uuid);
drop function if exists public.issue_password_write_permit(uuid, uuid, uuid);
-- An earlier draft guarded every insert with one trigger that made codes decoys.
drop trigger if exists guard_password_reset_request on public.password_reset_tokens;
drop trigger if exists guard_password_reset_request on public.password_reset_codes;
drop trigger if exists guard_password_reset_request on public.platform_password_reset_codes;
drop function if exists public.guard_password_reset_request();

/*
 * يستهلك رابط استعادة كلمة المرور المرسل بالبريد ذرّياً تحت قفل المستخدم نفسه،
 * ويُبطل بقية روابط المستخدم ورموزه المفتوحة ويحجز الكتابة باسم محاولة جديدة (D6/D7).
 *
 * Status: 'ok' | 'invalid' | 'expired' | 'consumed' | 'held'. The token is found by its
 * hash (unique index of migration 314); RLS limits it to the request company.
 * A link of a user no longer active in this company reads 'invalid'. The
 * locking reread can find no row when the link was deleted between the two
 * reads; that reads 'invalid' before any other check.
 */
create or replace function public.consume_password_reset_token(p_token_hash text)
returns table (status text, user_id uuid, token_id uuid, attempt_id uuid)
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
    return query select 'invalid'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;
  perform public.lock_password_reset_user(v_user);

  select * into v_row
    from public.password_reset_tokens t
   where t.token_hash = p_token_hash and t.company_id = v_company
   for update;
  if not found or v_row.user_id is distinct from v_user then
    return query select 'invalid'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;
  if not exists (
    select 1 from public.profiles p
     where p.company_id = v_company and p.id = v_user and p.is_active
  ) then
    return query select 'invalid'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;
  if public.password_reset_held(v_user) then
    return query select 'held'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;
  if v_row.used_at is not null then
    return query select 'consumed'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;
  -- clock_timestamp(): a call that waited on the user lock must not accept a
  -- link that expired during the wait.
  if v_row.expires_at <= clock_timestamp() then
    return query select 'expired'::text, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  -- Stamped after the lock, on the clock the 'reset' events use: `now()` is
  -- the transaction start, before any wait behind a reset.
  update public.password_reset_tokens t
     set used_at = clock_timestamp()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  update public.password_reset_codes c
     set consumed_at = clock_timestamp()
   where c.company_id = v_row.company_id and c.user_id = v_row.user_id and c.consumed_at is null;
  return query select 'ok'::text, v_row.user_id, v_row.id,
    public.begin_password_reset_inflight(v_company, v_row.user_id);
end;
$$;

/*
 * يعيد فتح رابط استُهلك للتو حين يرفض GoTrue كلمة المرور الجديدة رفضاً قاطعاً،
 * ليستعمله الشخص ثانية داخل مدة صلاحيته، للمحاولة التي ما زالت تملك الحجز الحيّ
 * وحدها. يعيد true إن أُعيد الفتح.
 *
 * Compare-and-set: only a row still used, unexpired, whose attempt still owns
 * the user's live reservation, and with no reset of the same user logged
 * since its `used_at`, and whose permit is unspent (351 stamps
 * `write_permit_spent_at` when a write uses it: a late write of an older
 * attempt landed).
 * A delayed callback whose reservation was taken over by a newer attempt
 * reopens nothing. The caller releases the reservation after this returns.
 * The ownership check locks the reservation row, so a password write that
 * spends the permit at the same time waits for this transaction and the
 * reopen sees the spend instead of racing it.
 */
create or replace function public.unconsume_password_reset_token(
  p_token_id uuid,
  p_attempt_id uuid
)
returns boolean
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
   where t.id = p_token_id and t.company_id = v_company;
  if v_user is null then
    return false;
  end if;
  perform public.lock_password_reset_user(v_user);

  select * into v_row
    from public.password_reset_tokens t
   where t.id = p_token_id and t.company_id = v_company
   for update;
  if not found or v_row.used_at is null or v_row.expires_at <= clock_timestamp() then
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
       and e.account_key = v_user::text and e.created_at >= v_row.used_at
  ) then
    return false;
  end if;

  update public.password_reset_tokens t
     set used_at = null
   where t.id = v_row.id and t.used_at = v_row.used_at;
  return true;
end;
$$;

/*
 * يُغلق روابط الاستعادة ورموزها المفتوحة لمستخدم في شركة، دون تسجيل حدث.
 *
 * Shared by the permit (right before a write) and the revoke (after one). A
 * row already consumed or used is left as it is, so the credential a
 * recovery just consumed keeps its own `consumed_at`/`used_at` and can still
 * be reopened by its attempt after a definitive refusal.
 */
create or replace function public.close_open_password_reset_credentials(
  p_company_id uuid,
  p_user_id uuid
)
returns void
language sql
security invoker
set search_path = public
as $$
  update public.password_reset_tokens t
     set expires_at = clock_timestamp()
   where t.company_id = p_company_id and t.user_id = p_user_id
     and t.used_at is null and t.expires_at > clock_timestamp();
  update public.password_reset_codes c
     set consumed_at = clock_timestamp()
   where c.company_id = p_company_id and c.user_id = p_user_id and c.consumed_at is null;
$$;

/*
 * يُبطل كل روابط الاستعادة ورموزها المفتوحة لمستخدم في الشركة بعد أي تغيير لكلمة
 * مروره، ويسجّل حدث 'reset' كي لا يُعاد فتح استهلاك أقدم.
 *
 * Runs under the user lock, so it serializes with every consume and unconsume
 * of the same user. The 'reset' event is what makes
 * `unconsume_password_reset_code` and `unconsume_password_reset_token` refuse
 * an older consume from now on. The company comes from
 * `password_reset_scope_company` (348).
 */
create or replace function public.revoke_password_reset_credentials(
  p_user_id uuid,
  p_company_id uuid default null
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.password_reset_scope_company(p_company_id);
begin
  if v_company is null or p_user_id is null then
    return;
  end if;
  perform public.lock_password_reset_user(p_user_id);
  insert into public.password_reset_events (company_id, kind, account_key, created_at)
  values (v_company, 'reset', p_user_id::text, clock_timestamp());
  perform public.close_open_password_reset_credentials(v_company, p_user_id);
end;
$$;

/*
 * يصدر تصريح كتابة كلمة المرور لمحاولة الشركة قبيل استدعاء GoTrue مباشرة، إن كانت ما
 * زالت تملك الحجز الحيّ: يُغلق بيانات الاستعادة المفتوحة للمستخدم في الشركة والمنصة،
 * ويضع وسم التغيير الإجباري عند الطلب، ثم يصدر التصريح. يعيد true إن صدر التصريح.
 *
 * Issued late on purpose: preparation between the reservation and the write
 * (a session sweep, a password check) can no longer spend the permit's 30 s.
 * Ownership is checked first, under the user lock and the reservation's row
 * lock; the closes may wait on other row locks, so the permit bound is
 * stamped only after them, on `clock_timestamp()`, and its whole TTL is
 * usable. The reservation is pushed to at least
 * `password_reset_inflight_ttl()` from that moment, so it always outlives the
 * permit. Closing the open credentials here, before the write, is what makes
 * them die even when the write's answer is lost or the finalize never runs;
 * the credential a recovery consumed for this attempt stays reopenable by it.
 * `p_set_must_change` is the super admin reset's forced change: set here, only
 * while this attempt owns the reservation, a reset that stalled past its
 * lease can no longer flag an account it then fails to give a new password.
 */
create or replace function public.issue_password_write_permit(
  p_user_id uuid,
  p_attempt_id uuid,
  p_company_id uuid default null,
  p_set_must_change boolean default false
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
  perform 1 from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id
     and i.owner_id = p_attempt_id and i.reserved_until > clock_timestamp()
   for update;
  if not found then
    return false;
  end if;
  perform public.close_open_password_reset_credentials(v_company, p_user_id);
  perform public.close_open_platform_password_reset_codes(p_user_id);
  if p_set_must_change then
    update public.profiles p
       set must_change_password = true
     where p.company_id = v_company and p.id = p_user_id;
  end if;
  update public.password_reset_inflight i
     set write_permit_until = clock_timestamp() + public.password_write_permit_ttl(),
         reserved_until = greatest(i.reserved_until,
                                   clock_timestamp() + public.password_reset_inflight_ttl())
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return true;
end;
$$;

/*
 * يصدر تصريح كتابة كلمة مرور مشرف المنصة قبيل استدعاء GoTrue مباشرة، إن كانت المحاولة
 * ما زالت تملك الحجز الحيّ، ويُغلق رموزه المفتوحة وبيانات الاستعادة المفتوحة لملفه في
 * الشركة إن وُجد. يعيد true إن صدر التصريح.
 *
 * Same rules and order as `issue_password_write_permit`. Runs as `service_role`, which
 * reads `profiles` directly: a super admin who is also a company profile has
 * one GoTrue password, so that company's open links and codes die too.
 */
create or replace function public.issue_platform_password_write_permit(
  p_user_id uuid,
  p_attempt_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid;
begin
  perform public.lock_password_reset_user(p_user_id);
  perform 1 from public.platform_password_reset_inflight i
   where i.user_id = p_user_id and i.owner_id = p_attempt_id
     and i.reserved_until > clock_timestamp()
   for update;
  if not found then
    return false;
  end if;
  perform public.close_open_platform_password_reset_codes(p_user_id);
  select p.company_id into v_company from public.profiles p where p.id = p_user_id;
  if v_company is not null then
    perform public.close_open_password_reset_credentials(v_company, p_user_id);
  end if;
  update public.platform_password_reset_inflight i
     set write_permit_until = clock_timestamp() + public.password_write_permit_ttl(),
         reserved_until = greatest(i.reserved_until,
                                   clock_timestamp() + public.password_reset_inflight_ttl())
   where i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return true;
end;
$$;

/*
 * يُنهي كتابة كلمة مرور مستخدم الشركة بعد قبول GoTrue لها: يحذف صف حجز هذه المحاولة،
 * وما دام الحجز لها وحيّاً يسجّل حدث 'reset' ويزيل وسم التغيير الإجباري عند الطلب، في
 * معاملة واحدة. يعيد true إن كان الحجز لها وحيّاً.
 *
 * Ownership is the owner id AND a live lease, judged under the user lock on
 * `clock_timestamp()`: an expired lease is no longer this attempt's, even
 * when no newer attempt replaced it. Nothing is closed here. Every
 * credential open at permit time was closed by the permit; while the lease
 * is live no link can be born and no code can get a usable hash (the guards
 * below); so whatever is open at finalize was requested after this write
 * and must survive. A stale finalize (lease lost or expired) logs no 'reset'
 * event either: stamped this late, it would postdate a newer attempt's
 * consume and block that attempt's reopen after a definitive refusal, while
 * every consume it could have protected was closed by the permit already.
 * Its own expired row is still deleted. The flag clear runs only for a live
 * owner, so an older recovery can never clear the flag a newer super admin
 * reset just set; that reset keeps `p_clear_must_change => false`, since its
 * permit sets the flag.
 */
create or replace function public.finalize_password_reset(
  p_user_id uuid,
  p_attempt_id uuid,
  p_company_id uuid default null,
  p_clear_must_change boolean default false
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := public.password_reset_scope_company(p_company_id);
  v_live boolean;
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  perform public.lock_password_reset_user(p_user_id);
  delete from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id
  returning i.reserved_until > clock_timestamp() into v_live;
  if not coalesce(v_live, false) then
    return false;
  end if;
  insert into public.password_reset_events (company_id, kind, account_key, created_at)
  values (v_company, 'reset', p_user_id::text, clock_timestamp());
  if p_clear_must_change then
    update public.profiles p
       set must_change_password = false
     where p.company_id = v_company and p.id = p_user_id and p.must_change_password;
  end if;
  return true;
end;
$$;

/*
 * يخبر هل للمستخدم كتابة كلمة مرور قيد التنفيذ: حجز حيّ في الشركة أو على جانب المنصة.
 *
 * Read by the two guards below only, which run as the table owner: no API
 * role can call it, and it reveals nothing to a caller. Volatile on purpose:
 * a stable function reads its caller's snapshot, which a guard took before
 * its lock, so a permit committed in between would be missed. Volatile, its
 * query takes a fresh snapshot after the lock.
 */
create or replace function public.password_write_in_flight(p_user_id uuid)
returns boolean
language sql
volatile
security invoker
set search_path = public
as $$
  select exists (
    select 1 from public.password_reset_inflight i
     where i.user_id = p_user_id and i.reserved_until > clock_timestamp())
  or exists (
    select 1 from public.platform_password_reset_inflight i
     where i.user_id = p_user_id and i.reserved_until > clock_timestamp());
$$;

/*
 * يرفض رابط استعادة جديداً لمستخدم ما دامت كتابة كلمة مرور له قيد التنفيذ، تحت قفله.
 *
 * BEFORE INSERT on `password_reset_tokens`: the token is usable from the
 * insert, so the link is refused with a fixed code; its request path logs
 * it and still answers the same acknowledgement. A user who is not a
 * profile of the row's company is passed through untouched, so the
 * composite foreign key rejects it exactly as without this guard and no
 * reservation is read for it. Fail-closed: this one waits on the user lock.
 * Security definer: it must see the platform reservation table.
 */
create or replace function public.guard_password_reset_link()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.user_id is null or not exists (
    select 1 from public.profiles p where p.company_id = new.company_id and p.id = new.user_id
  ) then
    return new;
  end if;
  perform public.lock_password_reset_user(new.user_id);
  if public.password_write_in_flight(new.user_id) then
    raise exception 'PASSWORD_RESET_WRITE_IN_FLIGHT' using errcode = '55000';
  end if;
  return new;
end;
$$;

/*
 * يرفض كتابة بصمة رمز استعادة جديدة لمستخدم ما دامت كتابة كلمة مرور له قيد التنفيذ،
 * دون انتظار قفله.
 *
 * BEFORE INSERT OR UPDATE OF code_hash on the company and platform code
 * tables. A request row stays real at the start step; only the send's hash
 * write makes it usable, so the refusal lands there: the update is rolled
 * back, the request stays pending, and a resend after the write delivers.
 * The user lock is only tried, never waited on, so a real account answers
 * as fast as a decoy; contention (a consume, permit or finalize of the user
 * running right now) reads as a write in flight. A company row whose user is
 * not a profile of its company is passed through for the foreign key, as in
 * the link guard. Security definer: it must see both reservation tables.
 */
create or replace function public.guard_password_reset_code()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.user_id is null or new.code_hash is null
     or (tg_op = 'UPDATE' and new.code_hash is not distinct from old.code_hash) then
    return new;
  end if;
  -- Nested: NEW of the platform table has no company_id to read.
  if tg_table_name = 'password_reset_codes' then
    if not exists (
      select 1 from public.profiles p where p.company_id = new.company_id and p.id = new.user_id
    ) then
      return new;
    end if;
  end if;
  if not public.try_lock_password_reset_user(new.user_id) then
    raise exception 'PASSWORD_RESET_WRITE_IN_FLIGHT' using errcode = '55000';
  end if;
  -- A separate statement after the lock, so it reads a snapshot taken once
  -- the lock is held: a permit that committed before then is seen.
  if public.password_write_in_flight(new.user_id) then
    raise exception 'PASSWORD_RESET_WRITE_IN_FLIGHT' using errcode = '55000';
  end if;
  return new;
end;
$$;

revoke execute on function public.password_write_in_flight(uuid)
  from public, anon, authenticated, company_service, service_role;
revoke execute on function public.guard_password_reset_link()
  from public, anon, authenticated, company_service, service_role;
revoke execute on function public.guard_password_reset_code()
  from public, anon, authenticated, company_service, service_role;

drop trigger if exists guard_password_reset_link on public.password_reset_tokens;
create trigger guard_password_reset_link
  before insert on public.password_reset_tokens
  for each row execute function public.guard_password_reset_link();
drop trigger if exists guard_password_reset_code on public.password_reset_codes;
create trigger guard_password_reset_code
  before insert or update of code_hash on public.password_reset_codes
  for each row execute function public.guard_password_reset_code();
drop trigger if exists guard_password_reset_code on public.platform_password_reset_codes;
create trigger guard_password_reset_code
  before insert or update of code_hash on public.platform_password_reset_codes
  for each row execute function public.guard_password_reset_code();

revoke execute on function public.consume_password_reset_token(text) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_token(uuid, uuid) from public, anon, authenticated;
grant execute on function public.consume_password_reset_token(text) to company_service;
grant execute on function public.unconsume_password_reset_token(uuid, uuid) to company_service;
revoke execute on function public.close_open_password_reset_credentials(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.close_open_password_reset_credentials(uuid, uuid)
  to company_service, service_role;
revoke execute on function public.revoke_password_reset_credentials(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_password_reset_credentials(uuid, uuid) to company_service, service_role;
revoke execute on function public.issue_password_write_permit(uuid, uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.issue_password_write_permit(uuid, uuid, uuid, boolean)
  to company_service, service_role;
revoke execute on function public.issue_platform_password_write_permit(uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.issue_platform_password_write_permit(uuid, uuid) to service_role;
revoke execute on function public.finalize_password_reset(uuid, uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.finalize_password_reset(uuid, uuid, uuid, boolean)
  to company_service, service_role;
