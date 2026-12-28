-- Migration 363: Atomic `revoke_user_role` RPC (#32).
--
-- What this migration does (safe to apply on top of already-applied migrations
-- 361 and 362):
-- 1. Adds `public.revoke_user_role(p_user_id uuid, p_role public.app_role)`
--    returning `jsonb` `{revoked: true, clearedTenantLink: boolean,
--    removedAssignments: number}` (`security definer`, fixed `search_path`).
--    The company comes from `public.current_company_id()` and the actor from
--    `auth.uid()` — no identity or company parameter is accepted from the
--    caller. `users.delete` is enforced inside the RPC with
--    `public.has_permission`, matching the server-function gate.
--    The target profile row is locked `FOR NO KEY UPDATE NOWAIT` before any
--    check or write: a concurrent ownership transfer
--    (`platform_set_company_owner` holds `FOR UPDATE`) fails fast with
--    SQLSTATE `55P03` (`lock_not_available`), and the `is_company_owner` flag
--    is read under that lock. The primary owner's `admin` role is never
--    revocable here (not even by the owner); the owner's `tenant` role is
--    revocable only by the owner themselves.
--    Link indicators (`profiles.tenant_id` and the `user_tenants` count) are
--    read before the `user_roles` row is deleted, only for the `tenant` role.
--    The row deletion is verified (`ROW_COUNT`) and the renter links are
--    cleared by the existing AFTER trigger of migration 359 — never by hand,
--    so the `pg_trigger_depth() > 1` exemption in `guard_profile_self_update`
--    keeps working. `write_audit` records `user.role.revoke` with the actor's
--    identity and the exact before/after keys in the same transaction, so a
--    failure rolls the whole revoke back and a manual retry writes no
--    duplicate audit row.
-- 2. Revokes EXECUTE from `public`, `anon`, `company_service` and
--    `service_role`; grants it to `authenticated` only.
--
-- Rollback notes:
-- `drop function if exists public.revoke_user_role(uuid, public.app_role);`
-- and restore `src/fns/revokeUserRole.ts` to its pre-363 multi-write version
-- (the server function calls the RPC, so the app must be rolled back first).

begin;

-- Fail fast on the function lock rather than queuing behind live traffic.
set local lock_timeout = '5s';

/**
 * يسحب دوراً من مستخدم داخل الشركة الحالية ذرياً مع تنظيف روابط المستأجر عبر
 * مشغّل 359 وتسجيل التدقيق في المعاملة نفسها، ويحمي دور المدير للمالك الأساسي.
 *
 * `security definer` so the role deletion and profile lock are not filtered by
 * caller RLS; the company is always `current_company_id()` and the actor
 * always `auth.uid()`. The `FOR NO KEY UPDATE NOWAIT` profile lock is what
 * turns a concurrent ownership transfer into an immediate `55P03` instead of
 * a stale read; the flag is then read under that lock. Tenant links are
 * cleared only by the migration 359 AFTER trigger on `user_roles` (manual
 * cleanup here would run at trigger depth 1 and be undone by
 * `guard_profile_self_update`). Audit is written in the same transaction.
 */
create or replace function public.revoke_user_role(
  p_user_id uuid,
  p_role public.app_role
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor_id uuid := auth.uid();
  v_company_id uuid := (select public.current_company_id());
  v_profile_found boolean := false;
  v_is_owner boolean := false;
  v_cleared_tenant_link boolean := false;
  v_removed_assignments integer := 0;
  v_deleted integer := 0;
begin
  if v_company_id is null then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  if v_actor_id is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  if not public.has_permission(v_actor_id, 'users.delete') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  if p_user_id is null or p_role is null then
    raise exception 'Role assignment was not found or cannot be revoked.'
      using errcode = 'P0002';
  end if;

  -- Lock the target profile first, NOWAIT: a concurrent ownership transfer
  -- fails fast with 55P03 instead of queuing, and the flag read below is
  -- under this lock.
  select p.is_company_owner
    into v_is_owner
    from public.profiles p
   where p.id = p_user_id
     and p.company_id = v_company_id
     for no key update nowait;
  v_profile_found := found;

  if not v_profile_found then
    raise exception 'Role assignment was not found or cannot be revoked.'
      using errcode = 'P0002';
  end if;

  if coalesce(v_is_owner, false) then
    if p_role = 'admin'::public.app_role then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
    if p_role = 'tenant'::public.app_role and v_actor_id is distinct from p_user_id then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
  end if;

  -- Read the link indicators before the role row goes away; the migration 359
  -- AFTER trigger does the actual cleanup when the `tenant` row is deleted.
  if p_role = 'tenant'::public.app_role then
    select exists (
             select 1
               from public.profiles p
              where p.id = p_user_id
                and p.company_id = v_company_id
                and p.tenant_id is not null
           ),
           (
             select count(*)::integer
               from public.user_tenants ut
              where ut.user_id = p_user_id
                and ut.company_id = v_company_id
           )
      into v_cleared_tenant_link, v_removed_assignments;
  end if;

  delete from public.user_roles ur
   where ur.company_id = v_company_id
     and ur.user_id = p_user_id
     and ur.role = p_role;
  get diagnostics v_deleted = row_count;

  if v_deleted = 0 then
    raise exception 'Role assignment was not found or cannot be revoked.'
      using errcode = 'P0002';
  end if;

  perform public.write_audit(
    'user.role.revoke',
    'user',
    p_user_id,
    jsonb_build_object('role', p_role::text),
    jsonb_build_object(
      'cleared_tenant_link', v_cleared_tenant_link,
      'removed_assignments', v_removed_assignments
    ),
    'success',
    null
  );

  return jsonb_build_object(
    'revoked', true,
    'clearedTenantLink', v_cleared_tenant_link,
    'removedAssignments', v_removed_assignments
  );
end;
$$;

revoke all on function public.revoke_user_role(uuid, public.app_role)
  from public, anon, authenticated, company_service, service_role;
grant execute on function public.revoke_user_role(uuid, public.app_role)
  to authenticated;

commit;
