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
-- enforces the permit is migration 351, applied only after the new bundle is
-- live; nothing here changes how a release that does not call it behaves.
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
--   - After GoTrue accepts a password, `finalize_password_reset` logs a
--     'reset' event FIRST, then releases only its own attempt's reservation
--     and, while that reservation is still its own, closes the user's open
--     links and codes in both scopes and, for a recovery, clears the
--     forced-change flag, in one transaction: an older recovery can never
--     clear the flag a newer super admin reset of the same account just set.
--   - Residual case, by design: GoTrue writes carry no attempt id, so the
--     guard of 351 can only match a write to the user's one live permit, not
--     to the request that sent it. A GoTrue request delayed past its own
--     permit's 30 s can still land on a NEWER attempt's permit if that permit
--     is live at the same moment. The newer attempt's own write then fails
--     and reads ambiguous (hold, no credential reopened); a reset that
--     completed is never overwritten, and the older write had already been
--     reported as failed or ambiguous to its own caller.
--   - No recovery credential can be born while a write of its user is in
--     flight: `guard_password_reset_request` takes the user lock on every new
--     link, company code and platform code, refuses a link and turns a code
--     into a decoy while a live reservation exists in either scope. So the
--     permit's close is complete, and a stale finalize (reservation lost
--     after its write) must close nothing: what is open then was requested
--     after that write and belongs to a newer recovery.
--
-- Rollback (after 351):
--   drop trigger if exists guard_password_reset_request on public.password_reset_tokens;
--   drop trigger if exists guard_password_reset_request on public.password_reset_codes;
--   drop trigger if exists guard_password_reset_request on public.platform_password_reset_codes;
--   drop function if exists public.guard_password_reset_request();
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

  update public.password_reset_tokens t
     set used_at = now()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  update public.password_reset_codes c
     set consumed_at = now()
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
 * since its `used_at`. A delayed callback whose reservation was taken over by
 * a newer attempt reopens nothing. The caller releases the reservation after
 * this returns.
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
  if not exists (
    select 1 from public.password_reset_inflight i
     where i.company_id = v_company and i.user_id = v_user
       and i.owner_id = p_attempt_id and i.reserved_until > clock_timestamp()
  ) then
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
     set consumed_at = now()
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
  insert into public.password_reset_events (company_id, kind, account_key)
  values (v_company, 'reset', p_user_id::text);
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
 * يُنهي كتابة كلمة مرور مستخدم الشركة بعد قبول GoTrue لها: يسجّل حدث 'reset' دائماً، ثم
 * يحرّر حجز هذه المحاولة وحدها، وما دام الحجز لها يُغلق بيانات الاستعادة المفتوحة في
 * الجانبين ويزيل وسم التغيير الإجباري عند الطلب، في معاملة واحدة. يعيد true إن كان
 * الحجز ما زال لها.
 *
 * The 'reset' event never depends on the reservation: it is what stops an
 * older consume from being reopened. The close does: the permit already
 * closed every credential open before the write and none can be created
 * while the reservation is live (`guard_password_reset_request`), so an
 * owned finalize closes, in both scopes, only what slipped past as a second
 * line; a stale one closes nothing, since whatever is open then was
 * requested after its write and belongs to a newer recovery. The flag clear
 * also runs only while this attempt still owns the reservation, under the
 * user lock, so an older recovery can never clear the flag a newer super
 * admin reset just set. The super admin reset keeps the default
 * `p_clear_must_change => false`, since its permit sets the flag.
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
begin
  if v_company is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  perform public.lock_password_reset_user(p_user_id);
  insert into public.password_reset_events (company_id, kind, account_key)
  values (v_company, 'reset', p_user_id::text);
  delete from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id;
  if not found then
    return false;
  end if;
  perform public.close_open_password_reset_credentials(v_company, p_user_id);
  perform public.close_open_platform_password_reset_codes(p_user_id);
  if p_clear_must_change then
    update public.profiles p
       set must_change_password = false
     where p.company_id = v_company and p.id = p_user_id and p.must_change_password;
  end if;
  return true;
end;
$$;

/*
 * يمنع ولادة بيانات استعادة جديدة لمستخدم ما دامت كتابة كلمة مرور له قيد التنفيذ: يقفل
 * المستخدم، ثم يرفض رابط البريد ويحوّل الرمز إلى طلب وهمي إن وُجد حجز حيّ في أي جانب.
 *
 * BEFORE INSERT on the company links and codes and on the platform codes.
 * The permit closes every credential open before the write; without this a
 * link or code requested between the permit and the write would survive it.
 * A code is not refused but made a decoy (no user): the start step must
 * answer a real account exactly like an unknown one. A link is refused with
 * a fixed code; its request path logs it and still answers the same
 * acknowledgement. Security definer: the company side must see the platform
 * reservation table and the reverse. It reads only the row's own user, and
 * no API role can call a trigger function.
 */
create or replace function public.guard_password_reset_request()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.user_id is null then
    return new;
  end if;
  perform public.lock_password_reset_user(new.user_id);
  if exists (
    select 1 from public.password_reset_inflight i
     where i.user_id = new.user_id and i.reserved_until > clock_timestamp())
  or exists (
    select 1 from public.platform_password_reset_inflight i
     where i.user_id = new.user_id and i.reserved_until > clock_timestamp())
  then
    if tg_table_name = 'password_reset_tokens' then
      raise exception 'PASSWORD_RESET_WRITE_IN_FLIGHT' using errcode = '55000';
    end if;
    new.user_id := null;
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_password_reset_request()
  from public, anon, authenticated, company_service, service_role;

drop trigger if exists guard_password_reset_request on public.password_reset_tokens;
create trigger guard_password_reset_request
  before insert on public.password_reset_tokens
  for each row execute function public.guard_password_reset_request();
drop trigger if exists guard_password_reset_request on public.password_reset_codes;
create trigger guard_password_reset_request
  before insert on public.password_reset_codes
  for each row execute function public.guard_password_reset_request();
drop trigger if exists guard_password_reset_request on public.platform_password_reset_codes;
create trigger guard_password_reset_request
  before insert on public.platform_password_reset_codes
  for each row execute function public.guard_password_reset_request();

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
