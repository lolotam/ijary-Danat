-- Migration 359: Clears the renter links when the `tenant` role row goes away.
--
-- What this migration does (safe to apply on top of already-applied migration 358):
-- 1. Updates `public.guard_profile_self_update()` (migration 338) with one
--    narrow exemption, so the cleanup trigger below may clear `tenant_id` on
--    the profile of a user who holds the renter role without `users.update`.
--    Every check of migration 338 stays: `tenant_id`, `company_id` and
--    `is_active` keep their old values on a user's own unpermitted update, and
--    `must_change_password` keeps its old value on any self-update. Identity
--    is still read through `public.request_user_id()`, never `auth.uid()`,
--    which `company_service` may not call (migration 338).
-- 2. Adds `public.tg_user_roles_cleanup_tenant_links()` (`security definer`,
--    `set search_path = public, pg_temp`): an AFTER trigger on
--    `public.user_roles` that clears the renter links — the
--    `profiles.tenant_id` portal pointer and the `user_tenants` rows — of the
--    user whose `tenant` role row was deleted, or moved by an UPDATE to
--    another role, user, or company.
-- 3. Revokes EXECUTE on that trigger function from `public`, `anon`,
--    `authenticated`, `company_service` and `service_role` (a trigger
--    function is never called directly).
-- 4. Creates the trigger `user_roles_cleanup_tenant_links`
--    (`after delete or update of role, user_id, company_id`) on
--    `public.user_roles`.
--
-- Why:
-- The `tenant` role is what ties a portal account to a renter, so the role row
-- and the links it justifies have to move together: revoking the role clears
-- both links by owner decision
-- (`docs/superpowers/specs/2026-08-01-users-roles-and-gmail-delete-design.md:51-72`).
-- The server path (`src/fns/revokeUserRole.ts`) clears the links before it
-- deletes the role row — but a direct `DELETE` on `user_roles` (a company
-- admin holding `users.delete`, or any other SQL path) leaves the links
-- behind: an account with no renter role still linked to a renter, and still
-- counted in the "Linked tenants" badge. Only the database sees every path to
-- the row, so the cleanup belongs in a trigger.
--
-- `security definer` because the caller's own RLS may not allow writing
-- another user's `profiles` row (`users.update`) or deleting their
-- `user_tenants` rows (`users.assign_tenants`), while the role row they
-- deleted they were allowed to delete.
--
-- The skips keep the trigger away from the paths that already remove those
-- rows on purpose: the company purge (migration 347) and the platform user
-- deletion (migrations 356 and 357) mark their transaction, and the
-- `auth.users` cascade removes the role row together with the user it
-- belonged to. A skip answers for a DELETE by a genuinely privileged caller
-- only — never for an UPDATE, where the user and the row both still exist,
-- and never for an API caller: the markers are set by platform RPCs, and an
-- API session carrying one must not keep the links alive after the role is
-- gone.
--
-- Fails closed. An API caller with no company context, or with a company
-- other than the row's, is refused with `COMPANY_REQUIRED` instead of a silent
-- no-op; so is any other caller whose resolved company differs from the
-- row's. If the portal pointer is still set after the cleanup, the statement
-- is refused with `TENANT_LINK_CLEANUP_BLOCKED`. Both use SQLSTATE `42501`.
--
-- This migration takes no lock of its own. A renter-role removal that races
-- `platform_delete_company_user` or `platform_set_company_owner` fails fast
-- with `55P03` (`lock_not_available`) because the BEFORE trigger of migration
-- 358 (`user_roles_protect_owner_tenant_role`) locks the user's profile row
-- `FOR NO KEY UPDATE NOWAIT` before this AFTER trigger runs.
--
-- Rollback notes:
-- 1. Drop `trigger user_roles_cleanup_tenant_links on public.user_roles` and
--    `function public.tg_user_roles_cleanup_tenant_links()`. A direct DELETE
--    on `user_roles`, or an UPDATE that moves a renter role row, then leaves
--    the links behind again.
-- 2. Restore `public.guard_profile_self_update()` to its migration 338
--    definition: re-apply its `create or replace function` statement from
--    `338_triggers_without_auth_schema.sql`. Recreating it keeps its
--    `EXECUTE` grants and revokes.
-- 3. Recreating only `tg_user_roles_cleanup_tenant_links()` in place keeps
--    the `EXECUTE` revokes from `public, anon, authenticated,
--    company_service, service_role` made here. They come back only through an
--    explicit re-grant, or by dropping the function and creating it anew —
--    re-apply the revoke after either.
-- 4. The `FOR NO KEY UPDATE NOWAIT` lock ordering between a renter-role
--    removal and the platform deletion and ownership-transfer RPCs lives in
--    migration 358, not here: this migration adds no lock, and rolling it
--    back leaves that ordering in place.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

/**
 * يمنع المستخدم غير المخوّل من تعديل حقول الربط والتعطيل في ملفه الشخصي،
 * ويمنع أي مستخدم من مسح علامة تغيير كلمة المرور عن نفسه، ويترك استثناءً
 * واحداً ضيقاً لمسح `tenant_id` عندما يُسحب دور المستأجر.
 *
 * Migration 338's body plus that one exemption. The definer trigger
 * `tg_user_roles_cleanup_tenant_links` clears `tenant_id` when the renter role
 * is revoked; for a user who holds that role without `users.update`, the reset
 * below would otherwise put the link straight back and the revoke would fail
 * with `TENANT_LINK_CLEANUP_BLOCKED`. The exemption needs all four of:
 * a privileged `current_user` — this function is `security invoker`: it sees
 * the definer trigger's owner on that path, but the caller itself on a direct
 * client update;
 * a call from inside a trigger — a direct update sees
 * `pg_trigger_depth() = 1`;
 * a `NULL` `new.tenant_id` — a clearing, never a re-pointing; and
 * the transaction-local marker naming exactly this profile, which only that
 * trigger sets. Only the `tenant_id` reset is skipped: `company_id`,
 * `is_active` and `must_change_password` stay guarded.
 *
 * Identity comes from `public.request_user_id()`, never `auth.uid()`:
 * `company_service` has no usage on schema `auth` (migration 338).
 */
create or replace function public.guard_profile_self_update()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := public.request_user_id();
  v_allow_revoked_tenant_unlink boolean :=
    current_user in ('service_role', 'postgres', 'supabase_admin')
    and pg_trigger_depth() > 1
    and new.tenant_id is null
    and coalesce(current_setting('ijary.clearing_revoked_tenant_link', true) = old.id::text, false);
begin
  if v_uid = old.id and not public.has_permission(v_uid, 'users.update') then
    if not v_allow_revoked_tenant_unlink then
      new.tenant_id := old.tenant_id;
    end if;
    new.company_id := old.company_id;
    new.is_active  := old.is_active;
  end if;
  if v_uid = old.id then
    new.must_change_password := old.must_change_password;
  end if;
  return new;
end;
$$;

/**
 * ينظّف روابط المستأجر (مؤشر بوابة المستأجر `profiles.tenant_id` وصفوف
 * `user_tenants`) عند حذف صف دور المستأجر من `user_roles` أو نقله إلى دور
 * أو مستخدم أو شركة أخرى.
 *
 * The role row and the links it justifies have to move together: the server
 * path clears the links before it deletes the row, but a direct DELETE on
 * `user_roles` — or an UPDATE that moves the renter row to another role, user,
 * or company — would leave the links behind on an account that no longer
 * holds the renter role.
 *
 * SECURITY DEFINER because the caller's own RLS may not allow writing another
 * user's `profiles` row or deleting their `user_tenants` rows, while the role
 * row they deleted they were allowed to delete.
 *
 * Caller classification reads the role GUC first, then the JWT `role` claim,
 * and falls back to `session_user`. That is the precedence of
 * `public.current_company_id()` (migration 342) whenever a `role` GUC or JWT
 * `role` claim is present; the last fallbacks differ — `session_user` here,
 * `auth.role()` there. It is never `current_user`, which
 * inside a `security definer` function is always the owner and would make
 * both classifications dead. Malformed token JSON raises here on purpose: an
 * unreadable token must fail closed, not fall through to a privileged branch.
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

  return null;
end;
$$;

revoke all on function public.tg_user_roles_cleanup_tenant_links()
  from public, anon, authenticated, company_service, service_role;

drop trigger if exists user_roles_cleanup_tenant_links on public.user_roles;
create trigger user_roles_cleanup_tenant_links
  after delete or update of role, user_id, company_id on public.user_roles
  for each row
  execute function public.tg_user_roles_cleanup_tenant_links();

commit;
