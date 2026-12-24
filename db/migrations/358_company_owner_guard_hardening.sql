-- Migration 358: Hardens primary-owner protection on `user_tenants` and
-- `user_roles`.
--
-- What this migration does (safe to apply on top of already-applied migration 357):
-- 1. Replaces `public.tg_user_tenants_protect_company_owner()` with a
--    `security definer` version that classifies the caller from the `role`
--    GUC plus the JWT `role` claim (never `current_user`, which is the owner
--    inside a definer and would make the check dead), fails closed on a
--    missing or mismatched company context, validates for API callers on
--    INSERT/UPDATE — after the permission gate, so unpermitted callers take
--    the uniform RLS denial instead of an existence oracle — that the parent
--    row belongs to the resolved company (`tenants` for `user_tenants`,
--    `profiles` for `user_roles`; the column default fills `company_id` from
--    the JWT claim, so a cross-company parent would otherwise surface only
--    as a raw `23503` FK error, and `user_roles` has no composite FK to
--    catch a forged label at all), and locks
--    the affected `public.profiles` rows with `FOR NO KEY UPDATE NOWAIT` in
--    a deterministic `order by p.id` before re-reading `is_company_owner`
--    from the locked rows. Contended locks fail fast with SQLSTATE `55P03`
--    (`lock_not_available`) instead of queueing behind an in-flight
--    ownership transfer.
-- 2. Gates the `authenticated` `BEFORE INSERT` path on `users.assign_tenants`
--    (user_tenants) and `users.update` (user_roles): a `BEFORE INSERT`
--    trigger runs before RLS `WITH CHECK`, so callers without the grant
--    return `new` and take the RLS denial instead of an owner oracle.
-- 3. Adds `public.tg_user_roles_protect_owner_tenant_role()` with the
--    same definer shape, guarding grant/change/revoke of the `tenant` role
--    for the primary owner, and serializing every `tenant`-role removal
--    against the same profiles locks. Only the privileged deletion paths
--    skip (`ijary.deleting_company` / `ijary.deleting_user` GUCs, or the
--    `auth.users` FK cascade where the user row is already gone). Creates
--    the BEFORE INSERT OR UPDATE OR DELETE trigger
--    `user_roles_protect_owner_tenant_role` on `public.user_roles`.
--
-- The previous draft's `public.is_company_owner_in_current_company(uuid)` is
-- gone: the owner check reads the locked `profiles` rows directly inside the
-- definer, and the only function added on top of 357 is the `user_roles`
-- guard of item 3.
--
-- Why:
-- Migration 357 is already applied in production. Its `user_tenants` trigger
-- is `security invoker`, so its `public.profiles` lookup runs under the
-- caller's RLS; a role with `users.assign_tenants` but without `users.read`
-- cannot see the owner's profile (`profiles_select_own_or_admin`) and the
-- guard fails open. Additionally, another `authenticated` admin could still
-- insert or update a `user_roles` row to grant `tenant` to the primary owner
-- directly via RLS. Caller-RLS lookups also race ownership transfers:
-- `platform_set_company_owner` holds `FOR UPDATE` on the affected profile
-- rows, so an unguarded delete/insert could act on a stale
-- `is_company_owner` flag; the `NOWAIT` lock here makes such writes fail
-- fast, and after the transfer commits the re-read refuses them with
-- `COMPANY_OWNER_PROTECTED`.
--
-- Rollback notes (restore migration 357 exactly):
-- Drop `trigger user_roles_protect_owner_tenant_role on public.user_roles`
-- and `function public.tg_user_roles_protect_owner_tenant_role()`, then
-- restore `public.tg_user_tenants_protect_company_owner()` to its migration
-- 357 definition (`security invoker`, direct `public.profiles` lookup under
-- caller RLS). This migration replaces tg_user_tenants_protect_company_owner()
-- in place and adds tg_user_roles_protect_owner_tenant_role() plus trigger
-- user_roles_protect_owner_tenant_role (no other objects).

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

-- يحمي ارتباطات المستأجرين للمالك الأساسي للشركة من الإضافة أو التعديل أو الحذف عبر العميل من غير المالك نفسه.
--
-- `security definer` so the `profiles` lookup cannot be blinded by caller
-- RLS (the 357 fail-open: `users.assign_tenants` without `users.read` sees
-- no owner row through `profiles_select_own_or_admin`). The affected profile
-- rows are locked `FOR NO KEY UPDATE NOWAIT` before the flag is re-read, so
-- a concurrent `platform_set_company_owner` either commits first (write is
-- then refused) or the write fails fast with `55P03`; no
-- `is_company_owner` filter in the `where` and no `SKIP LOCKED`, because
-- skipping a locked row would decide on a stale flag.
create or replace function public.tg_user_tenants_protect_company_owner()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Classify from the `role` GUC (falling back to `session_user` when no
  -- `set role` ran) and the JWT `role` claim, never `current_user`: inside
  -- `security definer` that is always the function owner and the check
  -- would be dead. The JWT claim closes the spoofing gap of a session GUC.
  v_caller_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    session_user
  );
  -- Malformed JSON raises here on purpose: an unreadable token must fail
  -- closed, not fall through to the privileged branches.
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  v_is_api_caller boolean :=
    v_caller_role in ('anon', 'authenticated', 'company_service')
    or v_jwt_role in ('anon', 'authenticated', 'company_service');
  v_company_id uuid := (select public.current_company_id());
  v_uid uuid;
  v_lock_ids uuid[] := '{}';
  v_protected_ids uuid[] := '{}';
  v_profile record;
begin
  -- Fail closed for API roles: no company context, or a row labeled for
  -- another company, is refused before any lock, parent probe, or owner
  -- lookup.
  if v_is_api_caller then
    if v_company_id is null
       or (tg_op in ('INSERT', 'UPDATE') and new.company_id is distinct from v_company_id)
       or (tg_op in ('DELETE', 'UPDATE') and old.company_id is distinct from v_company_id) then
      raise exception 'COMPANY_REQUIRED' using errcode = '42501';
    end if;
  end if;

  if v_caller_role = 'authenticated' or v_jwt_role = 'authenticated' then
    v_uid := (select auth.uid());

    -- `BEFORE INSERT` runs before RLS `WITH CHECK`: returning `new` for
    -- callers without the grant lets RLS reject them with its own denial
    -- instead of leaking who the owners are via `COMPANY_OWNER_PROTECTED`.
    -- It must also precede the parent check below, so probing random tenant
    -- ids yields the same RLS denial for foreign and in-company ids alike
    -- (no exists/not-exists oracle).
    if tg_op = 'INSERT'
       and not public.has_permission(v_uid, 'users.assign_tenants') then
      return new;
    end if;
  end if;

  -- Parent-company check for API INSERT/UPDATE, placed after the gate above
  -- for that oracle reason. The column default fills `company_id` from the
  -- JWT claim, so a cross-company `tenant_id` looks self-consistent to the
  -- label check and would only blow up later as a raw `23503` on
  -- `user_tenants_company_tenant_fkey`. Runs for permitted `authenticated`
  -- and `company_service` writes alike (`anon` never gets here — the context
  -- check above already refused it).
  if v_is_api_caller
     and tg_op in ('INSERT', 'UPDATE')
     and not exists (
       select 1
         from public.tenants t
        where t.id = new.tenant_id
          and t.company_id = v_company_id
     ) then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  if v_caller_role = 'authenticated' or v_jwt_role = 'authenticated' then
    if tg_op in ('INSERT', 'UPDATE') and v_uid is distinct from new.user_id then
      v_lock_ids := array_append(v_lock_ids, new.user_id);
      v_protected_ids := array_append(v_protected_ids, new.user_id);
    end if;

    -- The old row is always locked on delete/update (even for the owner's
    -- own writes) so the check below reads the flag under a lock; the
    -- protection only applies to writes by someone else.
    if tg_op in ('DELETE', 'UPDATE') then
      v_lock_ids := array_append(v_lock_ids, old.user_id);
      if v_uid is distinct from old.user_id then
        v_protected_ids := array_append(v_protected_ids, old.user_id);
      end if;
    end if;

    if cardinality(v_lock_ids) > 0 then
      for v_profile in
        select p.id, p.is_company_owner
          from public.profiles p
         where p.company_id = v_company_id
           and p.id = any(v_lock_ids)
         order by p.id
           for no key update nowait
      loop
        if v_profile.is_company_owner and v_profile.id = any(v_protected_ids) then
          raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
        end if;
      end loop;
    end if;
  elsif (v_caller_role = 'company_service' or v_jwt_role = 'company_service')
        and tg_op in ('DELETE', 'UPDATE') then
    -- Server functions enforce their own owner guards; lock the profile so
    -- this delete/update cannot race an in-flight ownership transfer.
    perform 1
      from public.profiles p
     where p.company_id = v_company_id
       and p.id = old.user_id
       for no key update nowait;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke all on function public.tg_user_tenants_protect_company_owner()
  from public, anon, authenticated, company_service, service_role;

-- يمنع منح دور المستأجر للمالك الأساسي للشركة أو تعديله أو سحبه عبر العميل من أي مستخدم غير المالك نفسه.
--
-- Same `security definer` shape as the `user_tenants` guard above, for the
-- `tenant` role in `user_roles`: migration 357 never guarded `user_roles` at
-- all, so another `authenticated` admin could grant (or revoke) the portal
-- role on the owner directly via RLS. Removals that only accompany a
-- company or user deletion skip the guard — but only for privileged
-- callers (the deletion GUCs are set by `security definer` RPCs and the
-- `auth.users` cascade runs as the superuser); an API role setting the GUC
-- itself is still refused.
create or replace function public.tg_user_roles_protect_owner_tenant_role()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    session_user
  );
  -- Same fail-closed stance as above: malformed token JSON raises here.
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  v_is_api_caller boolean :=
    v_caller_role in ('anon', 'authenticated', 'company_service')
    or v_jwt_role in ('anon', 'authenticated', 'company_service');
  v_is_privileged_caller boolean :=
    v_caller_role in ('service_role', 'postgres', 'supabase_admin')
    and not v_is_api_caller;
  v_company_id uuid := (select public.current_company_id());
  -- The tenant-role assignment is being removed: the row is deleted, or the
  -- update moves it to another role, user, or company.
  v_loses_tenant_role boolean :=
    tg_op in ('DELETE', 'UPDATE')
    and old.role = 'tenant'::public.app_role
    and (
      tg_op = 'DELETE'
      or new.role is distinct from 'tenant'::public.app_role
      or new.user_id is distinct from old.user_id
      or new.company_id is distinct from old.company_id
    );
  v_uid uuid;
  v_lock_ids uuid[] := '{}';
  v_protected_ids uuid[] := '{}';
  v_profile record;
begin
  -- Fail closed for API roles, same shape as the `user_tenants` guard: no
  -- company context, or a row labeled for another company, is refused
  -- before any lock, parent probe, or owner lookup.
  if v_is_api_caller then
    if v_company_id is null
       or (tg_op in ('INSERT', 'UPDATE') and new.company_id is distinct from v_company_id)
       or (tg_op in ('DELETE', 'UPDATE') and old.company_id is distinct from v_company_id) then
      raise exception 'COMPANY_REQUIRED' using errcode = '42501';
    end if;
  end if;

  if v_caller_role = 'authenticated' or v_jwt_role = 'authenticated' then
    v_uid := (select auth.uid());

    -- Same owner-oracle gate as `user_tenants`, matching the
    -- `user_roles_insert_permitted` RLS policy's `users.update` requirement.
    -- It must precede the parent check below for the same no-probe-oracle
    -- reason.
    if tg_op = 'INSERT'
       and not public.has_permission(v_uid, 'users.update') then
      return new;
    end if;
  end if;

  -- Parent-company check for API INSERT/UPDATE, placed after the gate above
  -- for that oracle reason: `user_roles` has no composite FK to `profiles`,
  -- so a forged row labeled with the caller's company but naming another
  -- company's user would otherwise satisfy every constraint. Runs for
  -- permitted `authenticated` and `company_service` writes alike (`anon`
  -- never gets here — the context check above already refused it).
  if v_is_api_caller
     and tg_op in ('INSERT', 'UPDATE')
     and not exists (
       select 1
         from public.profiles p
        where p.id = new.user_id
          and p.company_id = v_company_id
     ) then
    raise exception 'COMPANY_REQUIRED' using errcode = '42501';
  end if;

  if v_caller_role = 'authenticated' or v_jwt_role = 'authenticated' then
    if tg_op in ('INSERT', 'UPDATE')
       and new.role = 'tenant'::public.app_role
       and v_uid is distinct from new.user_id then
      v_lock_ids := array_append(v_lock_ids, new.user_id);
      v_protected_ids := array_append(v_protected_ids, new.user_id);
    end if;

    if tg_op in ('DELETE', 'UPDATE')
       and old.role = 'tenant'::public.app_role
       and v_uid is distinct from old.user_id then
      v_lock_ids := array_append(v_lock_ids, old.user_id);
      v_protected_ids := array_append(v_protected_ids, old.user_id);
    end if;

    if v_loses_tenant_role then
      v_lock_ids := array_append(v_lock_ids, old.user_id);
    end if;

    if cardinality(v_lock_ids) > 0 then
      for v_profile in
        select p.id, p.is_company_owner
          from public.profiles p
         where p.company_id = v_company_id
           and p.id = any(v_lock_ids)
         order by p.id
           for no key update nowait
      loop
        if v_profile.is_company_owner and v_profile.id = any(v_protected_ids) then
          raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
        end if;
      end loop;
    end if;
  elsif v_loses_tenant_role then
    -- Privileged deletion paths pass through: platform company/user purge
    -- RPCs carry the deletion GUCs, and an `auth.users` delete (GoTrue admin
    -- or FK cascade) has already removed the user row when this fires. Any
    -- other privileged removal is still allowed, but only after the profile
    -- lock below; API roles never reach this branch's skip.
    if tg_op = 'DELETE'
       and v_is_privileged_caller
       and (
         public.is_deleting_company(old.company_id)
         or coalesce(current_setting('ijary.deleting_user', true) = old.user_id::text, false)
         or not exists (select 1 from auth.users where id = old.user_id)
       ) then
      return old;
    end if;

    -- A privileged session that already resolved a company context must not
    -- touch another company's rows (mirrors the API check above).
    if not v_is_api_caller
       and v_company_id is not null
       and v_company_id is distinct from old.company_id then
      raise exception 'COMPANY_REQUIRED' using errcode = '42501';
    end if;

    perform 1
      from public.profiles p
     where p.company_id = case when v_is_api_caller then v_company_id else old.company_id end
       and p.id = old.user_id
       for no key update nowait;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke all on function public.tg_user_roles_protect_owner_tenant_role()
  from public, anon, authenticated, company_service, service_role;

drop trigger if exists user_roles_protect_owner_tenant_role on public.user_roles;
create trigger user_roles_protect_owner_tenant_role
  before insert or update or delete on public.user_roles
  for each row
  execute function public.tg_user_roles_protect_owner_tenant_role();

commit;
