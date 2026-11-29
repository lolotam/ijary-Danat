-- 350_password_reset_link_coordination.sql
--
-- يربط استعادة كلمة المرور بالرابط المرسل بالبريد (جدول 314) بتسلسل الرمز: استهلاك
-- الرابط ذرّياً تحت قفل المستخدم نفسه مع حجز «قيد التنفيذ»، والتراجع عنه بعد رفض
-- قاطع من GoTrue، والإنهاء بعد النجاح؛ ويضيف حارس قاعدة البيانات على `auth.users`
-- الذي لا يسمح بتغيير كلمة مرور إلا بتصريح كتابة حيّ (D7).
--
-- Depends on 314 (`password_reset_tokens`), 345 (`password_reset_codes`,
-- `password_reset_inflight`), 348 (lock, hold, reservation and permit helpers)
-- and 349 (`platform_password_reset_inflight`).
--
-- Why:
--   - D6/D7: the link and the code are two credentials for one recovery. The
--     link consume takes the same per-user lock and reservation as the code
--     consume, so two recoveries of one user never both reach the GoTrue update.
--   - A definitive GoTrue refusal (password policy) must not burn the link the
--     person just used: `unconsume_password_reset_token` reopens that one link
--     by compare-and-set on the `used_at` its consume wrote, and only when no
--     reset of the user succeeded since.
--   - After GoTrue accepts a password, `finalize_password_reset` closes the
--     user's open links AND code requests and logs a 'reset' event FIRST, then
--     releases only its own attempt's reservation, in one transaction: no
--     credential issued before the change can be used after it, and a caller
--     that outlived its reservation never frees a newer one.
--   - The write fence (`guard_password_write`): a timed-out client does not
--     stop GoTrue committing, and every lease expires. So the database itself
--     refuses any change of `auth.users.encrypted_password` that has no live
--     write permit for that user, and consumes the permit in the same
--     statement. A late write after its permit expired, or after its attempt
--     was released or turned into the ambiguous hold, fails inside GoTrue
--     (which answers 5xx) and leaves the password unchanged. Inserts and
--     updates that keep the password are not touched. Every password writer
--     of the app reserves first (348 `reserve_password_write`, 349
--     `reserve_platform_password_write`, or a consume).
--   - Residual case, by design: GoTrue writes carry no attempt id, so a write
--     delayed past its own permit's 30 s can still use a NEWER attempt's live
--     permit. The newer attempt's own write then fails and reads ambiguous;
--     a reset that completed is never overwritten.
--
-- Rollback:
--   drop trigger if exists guard_password_write on auth.users;
--   drop function if exists public.guard_password_write();
--   drop function if exists public.finalize_password_reset(uuid, uuid, uuid);
--   drop function if exists public.revoke_password_reset_credentials(uuid, uuid);
--   drop function if exists public.unconsume_password_reset_token(uuid);
--   drop function if exists public.consume_password_reset_token(text);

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
  perform public.lock_password_reset_user('company', v_user);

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
  if v_row.expires_at <= now() then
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
 * ليستعمله الشخص ثانية داخل مدة صلاحيته. يعيد true إن أُعيد الفتح.
 *
 * Compare-and-set: only a row still used, unexpired, and with no reset of the
 * same user logged since its `used_at`. The caller releases the in-flight
 * reservation separately, after this returns.
 */
create or replace function public.unconsume_password_reset_token(p_token_id uuid)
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
  perform public.lock_password_reset_user('company', v_user);

  select * into v_row
    from public.password_reset_tokens t
   where t.id = p_token_id and t.company_id = v_company
   for update;
  if not found or v_row.used_at is null or v_row.expires_at <= now() then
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
 * يُبطل كل روابط الاستعادة ورموزها المفتوحة لمستخدم في الشركة بعد أي تغيير لكلمة
 * مروره، ويسجّل حدث 'reset' كي لا يُعاد فتح استهلاك أقدم.
 *
 * Runs under the user lock, so it serializes with every consume and unconsume
 * of the same user. A row already consumed or used is left as it is; the
 * 'reset' event is what makes `unconsume_password_reset_code` and
 * `unconsume_password_reset_token` refuse it from now on. The company comes
 * from `password_reset_scope_company` (348).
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
  perform public.lock_password_reset_user('company', p_user_id);
  insert into public.password_reset_events (company_id, kind, account_key)
  values (v_company, 'reset', p_user_id::text);
  update public.password_reset_tokens t
     set expires_at = now()
   where t.company_id = v_company and t.user_id = p_user_id
     and t.used_at is null and t.expires_at > now();
  update public.password_reset_codes c
     set consumed_at = now()
   where c.company_id = v_company and c.user_id = p_user_id and c.consumed_at is null;
end;
$$;

/*
 * يُنهي كتابة كلمة مرور مستخدم الشركة بعد قبول GoTrue لها: يُبطل روابطه ورموزه المفتوحة
 * ويسجّل حدث 'reset' أولاً، ثم يحرّر حجز هذه المحاولة وحدها، في معاملة واحدة. يعيد
 * true إن كان الحجز ما زال لها.
 *
 * Revocation never depends on the reservation still being ours: a password
 * that changed must close every open credential, even when this caller
 * outlived its own reservation. Session sign-out and the must-change flag are
 * the caller's next steps; their failure can no longer skip this one.
 */
create or replace function public.finalize_password_reset(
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
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;
  perform public.revoke_password_reset_credentials(p_user_id, v_company);
  delete from public.password_reset_inflight i
   where i.company_id = v_company and i.user_id = p_user_id and i.owner_id = p_attempt_id;
  return found;
end;
$$;

/*
 * حارس كتابة كلمة المرور على `auth.users`: لا يسمح بتغيير `encrypted_password` إلا إذا
 * كان للمستخدم تصريح كتابة حيّ (شركة أو منصة)، ويستهلك التصريح في العبارة نفسها.
 *
 * Security definer because GoTrue writes as `supabase_auth_admin`, which has no
 * rights on the reservation tables; the owner bypasses RLS (a SQL test checks
 * it), and the fixed search_path keeps the lookup from being redirected. It
 * reads no company context: user ids are global, and only a reservation the
 * app took under the user lock can hold a live permit. The trigger's WHEN
 * clause keeps inserts and password-preserving updates out of it entirely.
 */
create or replace function public.guard_password_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.password_reset_inflight i
     set write_permit_until = null
   where i.user_id = new.id and i.write_permit_until > now();
  if found then
    return new;
  end if;
  update public.platform_password_reset_inflight i
     set write_permit_until = null
   where i.user_id = new.id and i.write_permit_until > now();
  if found then
    return new;
  end if;
  raise exception 'PASSWORD_WRITE_NOT_PERMITTED' using errcode = '42501';
end;
$$;

drop trigger if exists guard_password_write on auth.users;
create trigger guard_password_write
  before update on auth.users
  for each row
  when (old.encrypted_password is distinct from new.encrypted_password)
  execute function public.guard_password_write();

revoke execute on function public.consume_password_reset_token(text) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_token(uuid) from public, anon, authenticated;
grant execute on function public.consume_password_reset_token(text) to company_service;
grant execute on function public.unconsume_password_reset_token(uuid) to company_service;
revoke execute on function public.revoke_password_reset_credentials(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_password_reset_credentials(uuid, uuid) to company_service, service_role;
revoke execute on function public.finalize_password_reset(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.finalize_password_reset(uuid, uuid, uuid) to company_service, service_role;
revoke execute on function public.guard_password_write() from public, anon, authenticated, company_service, service_role;
