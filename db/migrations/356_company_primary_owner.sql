-- Migration 356: Company primary owner account (`profiles.is_company_owner`)
--
-- Why this exists and why the triggers work this way:
-- 1. Every company has at most one primary owner account (`is_company_owner = true`),
--    enforced by the partial unique index `profiles_one_owner_per_company`.
--    In normal operation it is the first admin created with the company; only
--    the super admin (`service_role`) can transfer it or delete the owner.
-- 2. Inside the company, no staff member (not even another admin or the owner
--    themselves) may delete the primary owner, deactivate them, move them to
--    another company, or strip/change their `admin` role. Server functions
--    enforce this before touching GoTrue, and the BEFORE triggers below are
--    the database backstop (`COMPANY_OWNER_PROTECTED`, SQLSTATE 42501).
-- 3. Why the DELETE branch on `profiles` does NOT treat `current_user` as
--    privileged: `profiles.id` references `auth.users(id) on delete cascade`.
--    When GoTrue deletes an `auth.users` row, Postgres fires the cascade
--    DELETE on `profiles` as the table owner (`postgres`). If the DELETE
--    trigger trusted `current_user in ('service_role', 'postgres', ...)`,
--    a company admin deleting the owner via GoTrue would look privileged and
--    bypass the guard. Instead:
--    - Full company purge (migration 347) sets the transaction-local GUC
--      `ijary.deleting_company = old.company_id::text`, which the DELETE
--      trigger explicitly allows.
--    - Super-admin single-user deletion (`platform_delete_company_user`) sets
--      the transaction-local GUC `ijary.deleting_user = p_user_id::text` and
--      deletes from `auth.users` in the same transaction, so any failure rolls
--      back cleanly and the company keeps its owner.
-- 4. Trigger functions and `platform_set_company_owner` are `security invoker`
--    with `search_path = public, pg_temp`; `platform_delete_company_user` is
--    `security definer` (matching migration 347) so it can delete from
--    `auth.users` atomically.
-- 5. The whole file is one explicit transaction: a new function is
--    executable by PUBLIC until its revoke, so they commit together. psql
--    runs with ON_ERROR_STOP=1, so a failure exits before `commit`.

begin;

-- Fail fast on DDL or row locks rather than queuing behind live traffic.
set local lock_timeout = '5s';

alter table public.profiles
  add column is_company_owner boolean not null default false;

create unique index profiles_one_owner_per_company
  on public.profiles (company_id)
  where is_company_owner;

-- Backfill: one primary owner per company.
-- Prefer an active admin over a deactivated one; within that, prefer the
-- earliest-created non-platform-admin profile holding `admin` whose role was
-- granted by a platform admin; fall back to the earliest non-platform-admin
-- `admin` in that company.
with ranked_owners as (
  select distinct on (p.company_id)
         p.id,
         p.company_id
    from public.profiles p
    join public.user_roles ur
      on ur.user_id = p.id
     and ur.company_id = p.company_id
     and ur.role = 'admin'
    left join public.platform_admins pa_grant
      on pa_grant.user_id = ur.granted_by
   where p.company_id is not null
     and not exists (
       select 1
         from public.platform_admins pa_self
        where pa_self.user_id = p.id
     )
     and not exists (
       select 1
         from public.profiles existing
        where existing.company_id = p.company_id
          and existing.is_company_owner
     )
   order by p.company_id, p.is_active desc, (pa_grant.user_id is not null) desc, p.created_at asc, p.id asc
)
update public.profiles p
   set is_company_owner = true
  from ranked_owners ro
 where p.id = ro.id
   and p.company_id = ro.company_id;

-- يحمي صف المالك الأساسي للشركة في جدول الملفات الشخصية من التعيين غير المصرح به عند الإدراج أو التعديل ومن التعطيل أو النقل أو الحذف.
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
       ) then
      if (select auth.uid()) is distinct from old.id then
        -- The browser client runs as `authenticated`; block another admin from
        -- altering the owner's sign-in/contact fields directly via RLS, while
        -- `company_service` enforces the same rule in `updateAppUser`.
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;
  end if;

  return new;
end;
$$;

create trigger profiles_protect_company_owner
  before insert or update or delete on public.profiles
  for each row
  execute function public.tg_profiles_protect_company_owner();

-- يحمي دور المدير للمالك الأساسي للشركة في جدول أدوار المستخدمين من الحذف أو التعديل، إلا في مسارات المنصة المصرح لها أو عند حذف الشركة أو المالك.
create or replace function public.tg_user_roles_protect_company_owner()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_privileged boolean := current_user in ('service_role', 'postgres', 'supabase_admin');
  -- Only privileged roles (definer RPCs and auth.users cascade) may use the
  -- deletion GUCs; a non-privileged caller setting them itself is refused.
  v_deleting_company boolean :=
    v_privileged
    and coalesce(current_setting('ijary.deleting_company', true) = old.company_id::text, false);
  v_deleting_user boolean :=
    v_privileged
    and coalesce(current_setting('ijary.deleting_user', true) = old.user_id::text, false);
begin
  if not v_privileged and not v_deleting_company and not v_deleting_user and old.role = 'admin' then
    if tg_op = 'DELETE'
       or new.role is distinct from old.role
       or new.user_id is distinct from old.user_id
       or new.company_id is distinct from old.company_id then
      if exists (
        select 1
          from public.profiles p
         where p.id = old.user_id
           and p.company_id = old.company_id
           and p.is_company_owner
      ) then
        raise exception 'COMPANY_OWNER_PROTECTED' using errcode = '42501';
      end if;
    end if;
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger user_roles_protect_company_owner
  before update or delete on public.user_roles
  for each row
  execute function public.tg_user_roles_protect_company_owner();

-- ينقل علامة المالك الأساسي للشركة إلى مدير نشط فيها ويسجّل ذلك في سجل تدقيق المنصة ضمن المعاملة نفسها؛ وعند تفعيل p_only_if_unowned يرفض النقل إذا كان للشركة مالك أساسي آخر.
create or replace function public.platform_set_company_owner(
  p_company_id uuid,
  p_user_id uuid,
  p_actor_id uuid,
  p_only_if_unowned boolean default false
)
returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_profile_found boolean := false;
  v_is_active boolean;
  v_has_admin boolean := false;
  v_prev_owner_id uuid;
begin
  perform public.platform_require_actor(p_actor_id);

  -- Serialize concurrent ownership transfers per company without blocking
  -- inserts that reference `companies(id)`.
  perform 1
    from public.companies
   where id = p_company_id
     for no key update;

  -- Lock the target profile, its admin role row, and the current owner profile
  -- before validating: the triggers on profiles/user_roles re-read the flag
  -- after the lock is released, so a concurrent demote/deactivate either waits
  -- and is then refused, or commits first and the RPC sees it.
  select p.is_active
    into v_is_active
    from public.profiles p
   where p.id = p_user_id
     and p.company_id = p_company_id
     for update;
  v_profile_found := found;

  select true
    into v_has_admin
    from public.user_roles ur
   where ur.user_id = p_user_id
     and ur.company_id = p_company_id
     and ur.role = 'admin'
     for update;
  v_has_admin := coalesce(v_has_admin, false);

  select p.id
    into v_prev_owner_id
    from public.profiles p
   where p.company_id = p_company_id
     and p.is_company_owner
     for update;

  if not v_profile_found then
    raise exception 'USER_NOT_FOUND' using errcode = 'P0002';
  end if;

  if exists (
    select 1
      from public.platform_admins pa
     where pa.user_id = p_user_id
  ) then
    raise exception 'OWNER_MUST_NOT_BE_PLATFORM_ADMIN' using errcode = '22023';
  end if;

  if not v_has_admin then
    raise exception 'OWNER_MUST_BE_ADMIN' using errcode = '22023';
  end if;

  if not v_is_active then
    raise exception 'OWNER_MUST_BE_ACTIVE' using errcode = '22023';
  end if;

  if coalesce(p_only_if_unowned, false)
     and v_prev_owner_id is not null
     and v_prev_owner_id <> p_user_id then
    raise exception 'OWNER_ALREADY_SET' using errcode = '22023';
  end if;

  if v_prev_owner_id is not null and v_prev_owner_id <> p_user_id then
    update public.profiles
       set is_company_owner = false
     where id = v_prev_owner_id
       and company_id = p_company_id;
  end if;

  update public.profiles
     set is_company_owner = true
   where id = p_user_id
     and company_id = p_company_id
     and not is_company_owner;

  insert into public.platform_audit_log (
    actor_id,
    company_id,
    action,
    entity,
    entity_id,
    before,
    after
  ) values (
    p_actor_id,
    p_company_id,
    'user.owner.transfer',
    'user',
    p_user_id,
    jsonb_build_object('owner_user_id', v_prev_owner_id),
    jsonb_build_object('owner_user_id', p_user_id)
  );

  return v_prev_owner_id;
end;
$$;

revoke all on function public.platform_set_company_owner(uuid, uuid, uuid, boolean)
  from public, anon, authenticated, company_service;
grant execute on function public.platform_set_company_owner(uuid, uuid, uuid, boolean)
  to service_role;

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

  -- `storage.objects.owner` references `auth.users` with no delete action.
  update storage.objects set owner = null where owner = p_user_id;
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
