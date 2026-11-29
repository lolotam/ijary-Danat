-- Migration 357: Primary-owner renter links (`user_tenants`, `profiles.tenant_id`)
-- and `storage.buckets.owner` cleanup on user deletion.
--
-- What this migration does (safe to apply on top of already-applied migration 356):
-- 1. Updates `public.platform_delete_company_user` to also clear
--    `storage.buckets.owner = null` before deleting from `auth.users`.
-- 2. Updates `public.tg_profiles_protect_company_owner` so another
--    `authenticated` user cannot alter the primary owner's `profiles.tenant_id`.
-- 3. Adds `public.tg_user_tenants_protect_company_owner` and the BEFORE trigger
--    `user_tenants_protect_company_owner` on `public.user_tenants` to block
--    another `authenticated` user from inserting, updating, or deleting renter
--    links for the primary owner.
--
-- Why:
-- Migration 356 is already applied in production. `storage.buckets.owner`
-- references `auth.users` with no delete action, which would block deleting a
-- user who owns a bucket; and another company admin could otherwise still
-- modify a primary owner's `tenant_id` or `user_tenants` rows directly via RLS.
--
-- Rollback notes:
-- Drop `trigger user_tenants_protect_company_owner on public.user_tenants` and
-- `function public.tg_user_tenants_protect_company_owner()`, then restore
-- `public.tg_profiles_protect_company_owner()` and
-- `public.platform_delete_company_user(uuid, uuid, uuid)` to their migration
-- 356 definitions.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

-- يحمي صف المالك الأساسي للشركة في جدول الملفات الشخصية من التعيين غير المصرح به عند الإدراج أو التعديل ومن التعطيل أو النقل أو الحذف أو تغيير ارتباط المستأجر.
create or replace function public.tg_profiles_protect_company_owner()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_privileged boolean := current_user in ('service_role', 'postgres', 'supabase_admin');
  -- Only trust the deletion GUCs when running as a privileged role (the
  -- security-definer purge/delete RPCs and the auth.users cascade run as
  -- postgres); a non-privileged caller setting the GUC itself is still
  -- refused, and a privileged caller without the GUC is also refused.
  v_deleting_company boolean :=
    v_privileged
    and coalesce(current_setting('ijary.deleting_company', true) = old.company_id::text, false);
  v_deleting_user boolean :=
    v_privileged
    and coalesce(current_setting('ijary.deleting_user', true) = old.id::text, false);
begin
  if tg_op = 'DELETE' then
    if old.is_company_owner and not v_deleting_company and not v_deleting_user then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' and not v_privileged then
    if new.is_company_owner then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
  end if;

  if tg_op = 'UPDATE' and not v_privileged then
    if new.is_company_owner is distinct from old.is_company_owner then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
    if old.is_company_owner
       and new.is_active is distinct from old.is_active
       and not new.is_active then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
    if old.is_company_owner
       and new.company_id is distinct from old.company_id then
      raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
    end if;
    if old.is_company_owner
       and current_user = 'authenticated'
       and (
         new.username is distinct from old.username
         or new.email is distinct from old.email
         or new.phone is distinct from old.phone
         or new.tenant_id is distinct from old.tenant_id
       ) then
      if (select auth.uid()) is distinct from old.id then
        -- The browser client runs as `authenticated`; block another admin from
        -- altering the owner's sign-in/contact/tenant fields directly via RLS,
        -- while `company_service` enforces the same rule in `updateAppUser`.
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;
  end if;

  return new;
end;
$$;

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
      if exists (
        select 1
          from public.profiles p
         where p.id = new.user_id
           and p.is_company_owner
      ) then
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;

    if tg_op in ('DELETE', 'UPDATE') and v_uid is distinct from old.user_id then
      if exists (
        select 1
          from public.profiles p
         where p.id = old.user_id
           and p.is_company_owner
      ) then
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

drop trigger if exists user_tenants_protect_company_owner on public.user_tenants;
create trigger user_tenants_protect_company_owner
  before insert or update or delete on public.user_tenants
  for each row
  execute function public.tg_user_tenants_protect_company_owner();

-- يحذف حساب مستخدم داخل شركة نهائياً من المصادقة والملف الشخصي ويسجّل ذلك في سجل تدقيق المنصة ضمن معاملة واحدة؛ لـ service_role فقط.
create or replace function public.platform_delete_company_user(
  p_company_id uuid,
  p_user_id uuid,
  p_actor_id uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_profile public.profiles%rowtype;
begin
  perform public.platform_require_actor(p_actor_id);

  perform 1
    from public.companies
   where id = p_company_id
     for no key update;

  select p.*
    into v_profile
    from public.profiles p
   where p.id = p_user_id
     and p.company_id = p_company_id
     for update;

  if not found then
    raise exception 'USER_NOT_FOUND' using errcode = 'P0002';
  end if;

  if exists (
    select 1
      from public.platform_admins pa
     where pa.user_id = p_user_id
  ) then
    raise exception 'PLATFORM_ADMIN_PROTECTED' using errcode = '42501';
  end if;

  perform set_config('ijary.deleting_user', p_user_id::text, true);

  -- `storage.objects.owner` and `storage.buckets.owner` reference `auth.users`
  -- with no delete action.
  update storage.objects set owner = null where owner = p_user_id;
  update storage.buckets set owner = null where owner = p_user_id;
  delete from auth.users where id = p_user_id;

  if exists (select 1 from public.profiles where id = p_user_id) then
    delete from public.profiles where id = p_user_id;
  end if;

  perform set_config('ijary.deleting_user', '', true);

  insert into public.platform_audit_log (
    actor_id,
    company_id,
    action,
    entity,
    entity_id,
    before
  ) values (
    p_actor_id,
    p_company_id,
    'user.delete',
    'user',
    p_user_id,
    jsonb_build_object(
      'username', v_profile.username,
      'display_name', v_profile.display_name,
      'was_company_owner', v_profile.is_company_owner
    )
  );
end;
$$;

revoke all on function public.platform_delete_company_user(uuid, uuid, uuid)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_delete_company_user(uuid, uuid, uuid)
  to service_role;

commit;
