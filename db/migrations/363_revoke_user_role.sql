-- Migration 363: Atomic `revoke_user_role` RPC (#32).
--
-- What this migration does (safe to apply on top of already-applied migrations
-- 359, 361 and 362):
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
--    and the `tenant_id` portal pointer are read under that lock. Then the
--    role assignment row is locked `FOR NO KEY UPDATE NOWAIT` and must exist
--    for the company and target before the owner guard runs: a missing role
--    answers the same `P0002` message for the owner and for everyone else
--    (no ownership oracle), and a concurrent removal of the row fails fast
--    with `55P03`. Only after that does the owner guard reject the primary
--    owner's `admin` role (never revocable here, not even by the owner) and
--    the owner's `tenant` role for anyone but the owner themselves.
--    `clearedTenantLink` is `profiles.tenant_id is not null`, read under the
--    profile lock, for the `tenant` role only. `removedAssignments` is the
--    number of `user_tenants` rows the migration 359 trigger actually
--    deleted — never a pre-count that could miss a link added before the
--    cleanup: the trigger reports `GET DIAGNOSTICS ROW_COUNT` right after its
--    delete through the transaction-local `ijary.revoked_tenant_assignments`
--    setting, and the RPC clears that setting before deleting the role row,
--    reads it and clears it again after, aborting the transaction when a
--    `tenant` revoke produced no valid count
--    (`TENANT_LINK_CLEANUP_COUNT_MISSING`). Authorization never reads that
--    setting and a caller-supplied value is discarded before the delete. For
--    any other role the count is zero.
--    The row deletion is verified (`ROW_COUNT`) and the renter links are
--    cleared by the existing AFTER trigger of migration 359 — never by hand,
--    so the `pg_trigger_depth() > 1` exemption in `guard_profile_self_update`
--    keeps working. `write_audit` records `user.role.revoke` with the actor's
--    identity and the exact before/after keys in the same transaction, so a
--    failure rolls the whole revoke back and a manual retry writes no
--    duplicate audit row.
-- 2. Replaces `public.tg_user_roles_cleanup_tenant_links()` (migration 359)
--    with the 359 definition unchanged except for the count transfer: one
--    `GET DIAGNOSTICS ROW_COUNT` and one `set_config` right after the
--    `user_tenants` delete. Contract, guards, skip markers, `security definer`,
--    fixed `search_path` and the EXECUTE revokes are preserved; the trigger
--    `user_roles_cleanup_tenant_links` created by 359 stays in place.
-- 3. Revokes EXECUTE on `revoke_user_role` from `public`, `anon`,
--    `company_service` and `service_role`; grants it to `authenticated` only.
--
-- Rollback notes:
-- 1. Roll the application back first: restore `src/fns/revokeUserRole.ts` to
--    its pre-363 multi-write version (the server function calls the RPC, so
--    it has to leave before the RPC does).
-- 2. Then `drop function if exists public.revoke_user_role(uuid, public.app_role);`
--    and restore `public.tg_user_roles_cleanup_tenant_links()` to its
--    migration 359 definition by re-applying its `create or replace function`
--    statement from `359_user_roles_tenant_link_cleanup.sql`, followed by the
--    `revoke all on function public.tg_user_roles_cleanup_tenant_links()`
--    statement from the same file. Recreating in place keeps the EXECUTE
--    revokes from `public, anon, authenticated, company_service,
--    service_role`; re-apply the revoke after either path.

begin;

-- Fail fast on the function lock rather than queuing behind live traffic.
set local lock_timeout = '5s';

/**
 * ينظّف روابط المستأجر (مؤشر بوابة المستأجر `profiles.tenant_id` وصفوف
 * `user_tenants`) عند حذف صف دور المستأجر من `user_roles` أو نقله إلى دور
 * أو مستخدم أو شركة أخرى، وينقل العدد الفعلي لصفوف `user_tenants` التي حذفها
 * إلى الإعداد المحلي `ijary.revoked_tenant_assignments` ليقرأه `revoke_user_role`.
 *
 * Migration 359's definition, unchanged except for the count transfer at the
 * end: `GET DIAGNOSTICS ROW_COUNT` immediately after the `user_tenants`
 * delete reports the rows actually deleted, so a link inserted before the
 * cleanup is counted rather than missed by an earlier count. Every guard,
 * skip marker, comment and privilege from 359 stays as it was.
 */
create or replace function public.tg_user_roles_cleanup_tenant_links()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  v_eff_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(v_jwt_role, ''),
    session_user
  );
  v_is_api_caller boolean := v_eff_role in ('anon', 'authenticated', 'company_service');
  -- Privileged only when the effective role is privileged AND the JWT claim
  -- carries no API role: a `postgres` session with a conflicting
  -- `authenticated` claim is neither API caller nor privileged, so it is
  -- believed for no skip.
  v_is_privileged_caller boolean :=
    v_eff_role in ('service_role', 'postgres', 'supabase_admin')
    and v_jwt_role not in ('anon', 'authenticated', 'company_service');
  v_caller_company uuid;
  v_deleted_assignments integer;
begin
  -- Only the renter role carries links; a staff role carries none.
  if old.role is distinct from 'tenant'::public.app_role then
    return null;
  end if;

  -- An UPDATE that leaves the renter role with the same user in the same
  -- company changes nothing about the links, even when it rewrites the row.
  if tg_op = 'UPDATE'
     and new.role is not distinct from 'tenant'::public.app_role
     and new.user_id is not distinct from old.user_id
     and new.company_id is not distinct from old.company_id then
    return null;
  end if;

  -- The three skips below answer for a DELETE by a genuinely privileged
  -- caller only. The markers are set by `security definer` RPCs, so an API
  -- session carrying a marker itself must not be believed: it would keep the
  -- links alive after the role is gone. They never answer for an UPDATE,
  -- where the user and the row both still exist.

  -- The company purge (migration 347) removes the whole company at once, and
  -- its own list already covers these tables.
  if tg_op = 'DELETE'
     and v_is_privileged_caller
     and public.is_deleting_company(old.company_id) then
    return null;
  end if;

  -- The platform user deletion (migrations 356 and 357) removes the user with
  -- everything attached to them.
  if tg_op = 'DELETE'
     and v_is_privileged_caller
     and coalesce(current_setting('ijary.deleting_user', true) = old.user_id::text, false) then
    return null;
  end if;

  -- The `auth.users` cascade removes the role row together with the user it
  -- belonged to, and the links went with the user. A cascade started by a
  -- session in neither list (GoTrue writes as `supabase_auth_admin`, migration
  -- 351) is believed for no skip and takes the explicit cleanup below instead,
  -- which ends in the same state.
  if tg_op = 'DELETE'
     and v_is_privileged_caller
     and not exists (select 1 from auth.users where id = old.user_id) then
    return null;
  end if;

  -- Defence in depth: never reach into another company's rows, and refuse
  -- rather than return quietly — an API caller with no company context
  -- cannot be shown to own the row.
  v_caller_company := (select public.current_company_id());
  if v_is_api_caller
     and (v_caller_company is null
          or v_caller_company is distinct from old.company_id) then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  -- A session that resolved a company context must not touch another
  -- company's rows either (same rule as the migration 358 guards).
  if not v_is_api_caller
     and v_caller_company is not null
     and v_caller_company is distinct from old.company_id then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  -- The user still holds the renter role in this company: the links stay.
  -- Defence in depth — the unique key (company_id, user_id, role) already
  -- forbids a second renter row, but the cleanup must not depend on it.
  if exists (
    select 1
      from public.user_roles r
     where r.user_id = old.user_id
       and r.company_id = old.company_id
       and r.role = 'tenant'::public.app_role
  ) then
    return null;
  end if;

  -- The marker lets this one statement past `guard_profile_self_update` for a
  -- user who lacks `users.update`; it is cleared before anything else runs.
  perform set_config('ijary.clearing_revoked_tenant_link', old.user_id::text, true);

  update public.profiles
     set tenant_id = null
   where id = old.user_id
     and company_id = old.company_id
     and tenant_id is not null;

  perform set_config('ijary.clearing_revoked_tenant_link', '', true);

  -- The pointer outlived the role: refuse the whole statement rather than
  -- leave the broken state this trigger exists to prevent.
  if exists (
    select 1
      from public.profiles p
     where p.id = old.user_id
       and p.company_id = old.company_id
       and p.tenant_id is not null
  ) then
    raise exception 'TENANT_LINK_CLEANUP_BLOCKED' using errcode = '42501';
  end if;

  delete from public.user_tenants
   where user_id = old.user_id
     and company_id = old.company_id;

  -- Count transfer for `revoke_user_role`: the rows actually deleted in this
  -- statement, never an earlier count, reported through a transaction-local
  -- setting the RPC clears before and after the delete. Never used for
  -- authorization.
  get diagnostics v_deleted_assignments = row_count;
  perform set_config('ijary.revoked_tenant_assignments', v_deleted_assignments::text, true);

  return null;
end;
$$;

revoke all on function public.tg_user_roles_cleanup_tenant_links()
  from public, anon, authenticated, company_service, service_role;

/**
 * يسحب دوراً من مستخدم داخل الشركة الحالية ذرياً مع تنظيف روابط المستأجر عبر
 * مشغّل 359 وتسجيل التدقيق في المعاملة نفسها، ويحمي دور المدير للمالك الأساسي.
 *
 * `security definer` so the role deletion and profile lock are not filtered by
 * caller RLS; the company is always `current_company_id()` and the actor
 * always `auth.uid()`. The `FOR NO KEY UPDATE NOWAIT` profile lock is what
 * turns a concurrent ownership transfer into an immediate `55P03` instead of
 * a stale read; the flag is then read under that lock. The role row is locked
 * `NOWAIT` and must exist before the owner guard, so a missing role answers
 * the same `P0002` for the owner and for everyone else. Tenant links are
 * cleared only by the migration 359 AFTER trigger on `user_roles` (manual
 * cleanup here would run at trigger depth 1 and be undone by
 * `guard_profile_self_update`), and `removedAssignments` is the count that
 * trigger actually deleted. Audit is written in the same transaction.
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
  v_tenant_id uuid;
  v_cleared_tenant_link boolean := false;
  v_removed_assignments integer := 0;
  v_deleted integer := 0;
  v_assignments_reported text;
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
  -- fails fast with 55P03 instead of queuing, and the flag and portal pointer
  -- read below are under this lock.
  select p.is_company_owner, p.tenant_id
    into v_is_owner, v_tenant_id
    from public.profiles p
   where p.id = p_user_id
     and p.company_id = v_company_id
     for no key update nowait;
  v_profile_found := found;

  if not v_profile_found then
    raise exception 'Role assignment was not found or cannot be revoked.'
      using errcode = 'P0002';
  end if;

  -- The assignment must exist for this company and target before the owner
  -- guard runs: a missing role answers the same P0002 for the owner and for
  -- everyone else, so the guard never becomes an ownership oracle. The row
  -- lock pins the assignment NOWAIT, so a concurrent removal of the same row
  -- fails fast with 55P03 instead of acting on a stale read.
  perform 1
     from public.user_roles ur
    where ur.company_id = v_company_id
      and ur.user_id = p_user_id
      and ur.role = p_role
      for no key update nowait;

  if not found then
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

  -- The portal pointer was read under the profile lock; only the `tenant`
  -- role carries renter links.
  if p_role = 'tenant'::public.app_role then
    v_cleared_tenant_link := v_tenant_id is not null;
  end if;

  -- Discard any value the caller may have planted in the count setting; only
  -- the migration 359 trigger fired by the delete below may write it.
  perform set_config('ijary.revoked_tenant_assignments', '', true);

  delete from public.user_roles ur
   where ur.company_id = v_company_id
     and ur.user_id = p_user_id
     and ur.role = p_role;
  get diagnostics v_deleted = row_count;

  if v_deleted = 0 then
    raise exception 'Role assignment was not found or cannot be revoked.'
      using errcode = 'P0002';
  end if;

  -- Read the count the trigger reported, then remove the setting in every
  -- path. A `tenant` revoke with no valid report aborts the transaction
  -- instead of reporting a guessed zero; any other role counts zero.
  v_assignments_reported := current_setting('ijary.revoked_tenant_assignments', true);
  perform set_config('ijary.revoked_tenant_assignments', '', true);
  if p_role = 'tenant'::public.app_role then
    if v_assignments_reported is null or v_assignments_reported !~ '^[0-9]+$' then
      raise exception 'TENANT_LINK_CLEANUP_COUNT_MISSING' using errcode = '55000';
    end if;
    v_removed_assignments := v_assignments_reported::integer;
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
