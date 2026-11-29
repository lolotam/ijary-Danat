-- Migration 358: Hardens primary-owner protection on `user_tenants` and
-- `user_roles`.
--
-- What this migration does (safe to apply on top of already-applied migration 357):
-- 1. Adds `public.is_company_owner_in_current_company(uuid)` (`security definer`,
--    `stable`, `set search_path = public, pg_temp`) to check whether a user is
--    the primary owner of the current company without relying on caller RLS.
-- 2. Updates `public.tg_user_tenants_protect_company_owner()` (`security invoker`)
--    to call `public.is_company_owner_in_current_company(...)` instead of
--    querying `public.profiles` directly under caller RLS.
-- 3. Adds `public.tg_user_roles_protect_owner_tenant_role()` (`security invoker`)
--    and the BEFORE INSERT OR UPDATE OR DELETE trigger
--    `user_roles_protect_owner_tenant_role` on `public.user_roles` to block
--    another `authenticated` user from granting or revoking the `tenant` role
--    for the primary owner.
--
-- Why:
-- Migration 357 is already applied in production. Its trigger
-- `tg_user_tenants_protect_company_owner()` is `security invoker`, so its
-- `public.profiles` lookup runs under the caller's RLS; a role with
-- `users.assign_tenants` but without `users.read` cannot see the owner's
-- profile (`profiles_select_own_or_admin`) and the guard fails open.
-- Additionally, another `authenticated` admin could still insert or update a
-- `user_roles` row to grant `tenant` to the primary owner directly via RLS.
--
-- Rollback notes:
-- Drop `trigger user_roles_protect_owner_tenant_role on public.user_roles` and
-- `function public.tg_user_roles_protect_owner_tenant_role()`, restore
-- `public.tg_user_tenants_protect_company_owner()` to its migration 357
-- definition, and drop `function public.is_company_owner_in_current_company(uuid)`.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

-- يتحقق مما إذا كان المستخدم هو المالك الأساسي للشركة الحالية دون الاعتماد على صلاحيات RLS للمستدعي.
--
-- Runs as `security definer` so callers with `users.assign_tenants` but
-- without `users.read` cannot bypass owner protection via `profiles` RLS.
create or replace function public.is_company_owner_in_current_company(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.profiles p
     where p.id = p_user_id
       and p.is_company_owner
       and p.company_id = (select public.current_company_id())
  );
$$;

revoke all on function public.is_company_owner_in_current_company(uuid)
  from public, anon;
grant execute on function public.is_company_owner_in_current_company(uuid)
  to authenticated, company_service, service_role;

-- يحمي ارتباطات المستأجرين للمالك الأساسي للشركة من الإضافة أو التعديل أو الحذف عبر العميل من غير المالك نفسه.
create or replace function public.tg_user_tenants_protect_company_owner()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_uid uuid;
begin
  -- Evaluate `auth.uid()` only after `current_user = 'authenticated'` is known
  -- (`company_service` has no access to schema `auth`, and server functions
  -- plus cascade/purge paths enforce their own guards).
  if current_user = 'authenticated' then
    v_uid := (select auth.uid());

    if tg_op in ('INSERT', 'UPDATE') and v_uid is distinct from new.user_id then
      if public.is_company_owner_in_current_company(new.user_id) then
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;

    if tg_op in ('DELETE', 'UPDATE') and v_uid is distinct from old.user_id then
      if public.is_company_owner_in_current_company(old.user_id) then
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

-- يمنع منح دور المستأجر للمالك الأساسي للشركة أو تعديله أو سحبه عبر العميل من أي مستخدم غير المالك نفسه.
create or replace function public.tg_user_roles_protect_owner_tenant_role()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  -- Evaluate `auth.uid()` only after `current_user = 'authenticated'` is known
  -- (`company_service` has no access to schema `auth`, and server functions
  -- enforce their own guards).
  if current_user = 'authenticated' then
    if tg_op in ('INSERT', 'UPDATE')
       and new.role = 'tenant'
       and (select auth.uid()) is distinct from new.user_id
       and public.is_company_owner_in_current_company(new.user_id) then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;

    if tg_op in ('DELETE', 'UPDATE')
       and old.role = 'tenant'
       and (select auth.uid()) is distinct from old.user_id
       and public.is_company_owner_in_current_company(old.user_id) then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

drop trigger if exists user_roles_protect_owner_tenant_role on public.user_roles;
create trigger user_roles_protect_owner_tenant_role
  before insert or update or delete on public.user_roles
  for each row
  execute function public.tg_user_roles_protect_owner_tenant_role();

commit;
