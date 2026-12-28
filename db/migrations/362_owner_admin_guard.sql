-- Migration 362: Hardens the primary-owner `admin` role guard on `user_roles`.
--
-- What this migration does (safe to apply on top of already-applied migration 361):
-- 1. Replaces `public.tg_user_roles_protect_company_owner()` (migration 356)
--    with a `security definer` version. The 356 body is `security invoker`, so
--    its `public.profiles` lookup ran under the caller's RLS: a staff member
--    holding `users.delete` without `users.read` could not see the owner's
--    profile (`profiles_select_own_or_admin`, migration 256) and the guard
--    failed open on the owner's `admin` role. Caller identity uses the same
--    role-GUC-then-JWT-role-then-`session_user` precedence as migration 358
--    (never `current_user`, which is the owner inside a definer), and the
--    claims are only read once the row is known to lose an `admin` role, so
--    the trigger never interferes with other roles — in particular the
--    isolated 359 cleanup tests that feed it malformed or mismatched claims.
--    API callers with a missing or mismatched company context fail closed
--    with `COMPANY_REQUIRED`; the affected profile row is locked
--    `FOR NO KEY UPDATE NOWAIT` before `is_company_owner` is re-read, so a
--    concurrent `platform_set_company_owner` either commits first (the
--    removal is then refused with `COMPANY_OWNER_PROTECTED`) or the write
--    fails fast with SQLSTATE `55P03`. Deletion paths that carry the
--    transaction-local `ijary.deleting_company` / `ijary.deleting_user`
--    markers are skipped only for genuinely privileged callers (privileged
--    role with no API JWT claim), matching migration 358.
--    No RLS policy is added or changed: the guard acts on the rows that
--    reach it, and read visibility stays exactly as migration 256 defined it.
--
-- The trigger `user_roles_protect_company_owner` (BEFORE UPDATE OR DELETE on
-- `public.user_roles`, migration 356) is kept as is; `create or replace`
-- swaps the function body it calls.
--
-- Rollback notes (restore migration 356):
-- Re-apply the `create or replace function public.tg_user_roles_protect_company_owner()`
-- statement from `356_company_primary_owner.sql` (`security invoker`, body
-- reading `current_user`). The trigger keeps firing. Recreating the
-- function in place keeps the `EXECUTE` revokes from `public, anon,
-- authenticated, company_service, service_role` made here; 356's prior
-- default privileges return only through an explicit re-grant.

begin;

-- Fail fast on the function lock rather than queuing behind live traffic.
set local lock_timeout = '5s';

/**
 * يحمي دور المدير (`admin`) للمالك الأساسي للشركة من الحذف أو التعديل عبر
 * مستدعي الشركة، مع إغلاق السياق الغائب أو المخالف وقراءة الهوية من GUC الدور
 * ثم ادعاء JWT ثم `session_user` لا من `current_user` داخل definer.
 *
 * `security definer` so the `profiles` lookup cannot be blinded by caller RLS
 * (the 356 fail-open: `users.delete` without `users.read` cannot see the
 * owner's profile). The JWT claims are parsed only after the row is known to
 * lose an `admin` role: `tenant` rows (and no-op updates) return immediately,
 * so the 359 cleanup trigger's own claim handling — including its fail-closed
 * tests on malformed or mismatched claims — is never pre-empted here.
 * Deletion markers (`ijary.deleting_company` / `ijary.deleting_user`) are
 * honoured only for genuinely privileged callers (privileged effective role
 * with no API JWT claim), as in migration 358.
 * The target profile row is locked `FOR NO KEY UPDATE NOWAIT` before
 * `is_company_owner` is re-read; contended locks fail fast with `55P03`.
 */
create or replace function public.tg_user_roles_protect_company_owner()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_jwt_role text;
  v_eff_role text;
  v_is_api_caller boolean;
  v_is_privileged_caller boolean;
  v_company_id uuid;
  v_is_owner boolean;
begin
  -- Only losing an `admin` role can touch the owner's primary admin
  -- assignment. Everything else returns before reading any claim; the
  -- DELETE branch is separated so `new` is never touched when it is unset.
  if old.role <> 'admin'::public.app_role then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if tg_op = 'UPDATE'
     and new.role is not distinct from old.role
     and new.user_id is not distinct from old.user_id
     and new.company_id is not distinct from old.company_id then
    return new;
  end if;

  -- Same role-GUC-then-JWT-role-then-`session_user` precedence as the
  -- migration 358 guards and `public.current_company_id()`; malformed token
  -- JSON raises here on purpose so an unreadable token fails closed.
  v_jwt_role := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  v_eff_role := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(v_jwt_role, ''),
    session_user
  );
  v_is_api_caller := v_eff_role in ('anon', 'authenticated', 'company_service');
  -- Privileged only when the effective role is privileged AND the JWT claim
  -- carries no API role; a `postgres` session with a conflicting API claim is
  -- neither API caller nor privileged and cannot skip the owner guard.
  v_is_privileged_caller :=
    v_eff_role in ('service_role', 'postgres', 'supabase_admin')
    and v_jwt_role not in ('anon', 'authenticated', 'company_service');

  -- Company purge (migration 347) and platform single-user deletion
  -- (migrations 356/357) mark their transaction; only a privileged caller
  -- is believed. A direct `auth.users` cascade is not skipped: deleting the
  -- owner's auth row without clearing the flag must still fail.
  if tg_op = 'DELETE'
     and v_is_privileged_caller
     and (
       public.is_deleting_company(old.company_id)
       or coalesce(current_setting('ijary.deleting_user', true) = old.user_id::text, false)
     ) then
    return old;
  end if;

  v_company_id := (select public.current_company_id());

  if v_is_api_caller then
    if v_company_id is null
       or old.company_id is distinct from v_company_id
       or (tg_op = 'UPDATE' and new.company_id is distinct from v_company_id) then
      raise exception 'COMPANY_REQUIRED' using errcode = '42501';
    end if;
  elsif v_company_id is not null
        and (
          v_company_id is distinct from old.company_id
          or (tg_op = 'UPDATE' and v_company_id is distinct from new.company_id)
        ) then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  -- Lock the owner's profile row and read the flag under the lock; the
  -- scalar target keeps a missing profile a quiet `null`. A non-privileged
  -- caller — API role or the limbo of a privileged session with a conflicting
  -- API claim — is refused on the owner.
  select p.is_company_owner
    into v_is_owner
    from public.profiles p
   where p.company_id = old.company_id
     and p.id = old.user_id
     for no key update nowait;

  if coalesce(v_is_owner, false) and not v_is_privileged_caller then
    raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke all on function public.tg_user_roles_protect_company_owner()
  from public, anon, authenticated, company_service, service_role;

commit;
