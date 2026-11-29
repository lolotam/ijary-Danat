-- 351_password_write_guard.sql
--
-- حارس كتابة كلمة المرور على `auth.users`: يرفض أي تغيير لـ `encrypted_password` ليس له
-- تصريح كتابة حيّ صادر لمحاولة تملك الحجز (D7)، ويستهلك التصريح في العبارة نفسها.
--
-- ROLLOUT ORDER (read before applying):
--   1. Apply 345-350 while the previous release runs.
--   2. Stop every web and worker instance, then wait out the 2-minute
--      ambiguous hold, so no GoTrue password update is in flight.
--   3. Apply this migration.
--   4. Start the new web AND worker bundle, which calls
--      `issue_password_write_permit` / `issue_platform_password_write_permit`
--      right before every GoTrue password write.
--   An old instance writes passwords without a permit, so it must never run
--   with this trigger; the new bundle must never run without it, or a late
--   GoTrue write could overwrite a newer reset. See `deploy/ijary/README.md`.
--
-- Depends on 345 (`password_reset_inflight`), 349
-- (`platform_password_reset_inflight`) and 350 (the late permit).
--
-- Why:
--   - A timed-out client does not stop GoTrue committing, and every lease
--     expires. So the database itself refuses a password change that has no
--     live permit, and consumes the permit in the same statement. A late write
--     after its permit expired, or after its attempt was released or turned
--     into the ambiguous hold, fails inside GoTrue (which answers 5xx) and
--     leaves the password unchanged.
--   - One reservation per GoTrue user across company and platform (348/349),
--     so at most one row can hold a permit; the guard consumes that owning
--     row's permit only.
--   - The row is locked first and expiry is judged on `clock_timestamp()`
--     after the lock: an update that waited behind another transaction
--     holding the row cannot pass on a permit that expired while it waited.
--   - Residual case, documented in 350 and spec D7: GoTrue carries no attempt
--     id, so a write delayed past its own permit can land on a newer
--     attempt's live permit.
--
-- Rollback (drop the trigger FIRST, then roll back the app if needed):
--   drop trigger if exists guard_password_write on auth.users;
--   drop function if exists public.guard_password_write();

/*
 * حارس كتابة كلمة المرور على `auth.users`: لا يسمح بتغيير `encrypted_password` إلا إذا
 * كان للمستخدم تصريح كتابة حيّ في صف الحجز الذي يملكه (شركة أو منصة)، ويستهلكه.
 *
 * Security definer because GoTrue writes as `supabase_auth_admin`, which has no
 * rights on the reservation tables; the owner bypasses RLS (a SQL test checks
 * it), and the fixed search_path keeps the lookup from being redirected. It
 * reads no company context: user ids are global, and only a reservation the
 * app took under the user lock can hold a permit. `for update` then
 * `clock_timestamp()` is deliberate: `now()` is the transaction start, and a
 * row lock can be waited on for longer than the permit lives.
 */
create or replace function public.guard_password_write()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_permit timestamptz;
  v_reserved timestamptz;
begin
  select i.owner_id, i.write_permit_until, i.reserved_until into v_owner, v_permit, v_reserved
    from public.password_reset_inflight i
   where i.user_id = new.id and i.write_permit_until is not null
   for update;
  -- An expired company permit (a caller that died) falls through: the one
  -- live reservation of the user may be the platform one.
  if found and v_permit > clock_timestamp() and v_reserved > clock_timestamp() then
    update public.password_reset_inflight i
       set write_permit_until = null, write_permit_spent_at = clock_timestamp()
     where i.user_id = new.id and i.owner_id = v_owner;
    return new;
  end if;

  select i.owner_id, i.write_permit_until, i.reserved_until into v_owner, v_permit, v_reserved
    from public.platform_password_reset_inflight i
   where i.user_id = new.id and i.write_permit_until is not null
   for update;
  if found and v_permit > clock_timestamp() and v_reserved > clock_timestamp() then
    update public.platform_password_reset_inflight i
       set write_permit_until = null, write_permit_spent_at = clock_timestamp()
     where i.user_id = new.id and i.owner_id = v_owner;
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

revoke execute on function public.guard_password_write()
  from public, anon, authenticated, company_service, service_role;
