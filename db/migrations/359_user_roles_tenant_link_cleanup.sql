-- Migration 359: Clears the renter links when the `tenant` role row goes away.
--
-- What this migration does (safe to apply on top of already-applied migration 358):
-- 1. Adds `public.tg_user_roles_cleanup_tenant_links()` (`security definer`,
--    `set search_path = public, pg_temp`): an AFTER trigger on
--    `public.user_roles` that clears the renter links — the
--    `profiles.tenant_id` portal pointer and the `user_tenants` rows — of the
--    user whose `tenant` role row was deleted or changed to another role.
-- 2. Revokes EXECUTE on that trigger function from `public` and `anon`
--    (a trigger function is never called directly).
-- 3. Creates the trigger `user_roles_cleanup_tenant_links`
--    (`after delete or update of role`) on `public.user_roles`.
--
-- Why:
-- The `tenant` role is what ties a portal account to a renter, so the role row
-- and the links it justifies have to move together. The server path
-- (`src/fns/revokeUserRole.ts`) clears the links before it deletes the role
-- row — but a direct `DELETE` on `user_roles` (a company admin holding
-- `users.delete`, or any other SQL path) leaves the links behind: an account
-- with no renter role still linked to a renter, and still counted in the
-- "Linked tenants" badge. Only the database sees every path to the row, so
-- the cleanup belongs in a trigger.
--
-- `security definer` because the caller's own RLS may not allow writing
-- another user's `profiles` row or deleting their `user_tenants` rows
-- (`users.assign_tenants`), while the role row they deleted they were allowed
-- to delete.
--
-- The skips keep the trigger away from the paths that already remove those
-- rows on purpose: the company purge (migration 347) and the platform user
-- deletion (migration 356) mark their transaction, and the `auth.users`
-- cascade removes the role row together with the user it belonged to.
--
-- Rollback notes:
-- Drop `trigger user_roles_cleanup_tenant_links on public.user_roles` and
-- `function public.tg_user_roles_cleanup_tenant_links()`.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

-- ينظّف روابط المستأجر (رابط بوابة المستأجر في الملف الشخصي وصفوف user_tenants) عند فقدان دور المستأجر من جدول أدوار المستخدمين.
--
-- The role row and the links it justifies have to move together: the server
-- path clears the links before it deletes the row, but a direct DELETE on
-- `user_roles` — or an UPDATE that swaps the role away from `tenant` — would
-- leave the links behind on an account that no longer holds the renter role.
--
-- SECURITY DEFINER because the caller's own RLS may not allow writing another
-- user's `profiles` row or deleting their `user_tenants` rows, while the role
-- row they deleted they were allowed to delete.
create or replace function public.tg_user_roles_cleanup_tenant_links()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller_company uuid;
begin
  -- Only the renter role carries links; a staff role carries none.
  if old.role is distinct from 'tenant'::public.app_role then
    return null;
  end if;

  -- An UPDATE that keeps the renter role changes nothing about the links.
  if tg_op = 'UPDATE' and new.role is not distinct from 'tenant'::public.app_role then
    return null;
  end if;

  -- The company purge (migration 347) removes the whole company at once, and
  -- its own list already covers these tables.
  if public.is_deleting_company(old.company_id) then
    return null;
  end if;

  -- The platform user deletion (migration 356) removes the user with
  -- everything attached to them. Only a privileged session may claim that
  -- marker: an API caller could otherwise set the GUC itself and keep the
  -- links alive after the role is gone.
  if coalesce(current_setting('ijary.deleting_user', true) = old.user_id::text, false)
     and coalesce(
           nullif(nullif(current_setting('role', true), 'none'), ''),
           nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', ''),
           ''
         ) not in ('anon', 'authenticated', 'company_service') then
    return null;
  end if;

  -- The `auth.users` cascade removes the role row together with the user it
  -- belonged to, and the links went with the user.
  if not exists (select 1 from auth.users where id = old.user_id) then
    return null;
  end if;

  -- Defence in depth: never reach into another company's rows.
  v_caller_company := (select public.current_company_id());
  if v_caller_company is not null and v_caller_company is distinct from old.company_id then
    return null;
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

  update public.profiles
     set tenant_id = null
   where id = old.user_id
     and company_id = old.company_id
     and tenant_id is not null;

  delete from public.user_tenants
   where user_id = old.user_id
     and company_id = old.company_id;

  return null;
end;
$$;

revoke all on function public.tg_user_roles_cleanup_tenant_links() from public, anon;

drop trigger if exists user_roles_cleanup_tenant_links on public.user_roles;
create trigger user_roles_cleanup_tenant_links
  after delete or update of role on public.user_roles
  for each row
  execute function public.tg_user_roles_cleanup_tenant_links();

commit;
