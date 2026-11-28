-- 338_triggers_without_auth_schema.sql
--
-- يجعل مشغّلَي حماية الملف الشخصي وإعدادات النسخ الاحتياطي يقرآن هوية المستدعي من
-- مطالبات الطلب مباشرة، بدل `auth.uid()`، حتى يعملا عند الكتابة بدور
-- `company_service` الذي لا يملك صلاحية استخدام مخطط `auth`.
--
-- Found in the quickstart Phase 2 local check (2026-11-28): a company's first
-- admin could not finish the forced password change. `changeOwnPassword`
-- clears `profiles.must_change_password` as `company_service`, the update fires
-- `guard_profile_self_update` (migration 316), and its `auth.uid()` call failed
-- with "permission denied for schema auth": company_service has no usage on
-- that schema (same reason migrations 306 and 308 avoid it). Migration 316
-- assumed `auth.uid()` simply returned null for that role. Its SQL test passed
-- only because an owner-run update had already cached the trigger's plan with
-- the name resolved.
--
-- Both security-invoker triggers in `public` that referenced schema `auth` now
-- read `sub` from `request.jwt.claims`, which is what `auth.uid()` returns for
-- an authenticated caller; a company_service token carries no `sub`, so they
-- see null there exactly as migration 316 intended. Behaviour for signed-in
-- users is unchanged.
--
-- Rollback: re-apply guard_profile_self_update from migration 316 and
-- companies_backup_settings_protect from migration 146.
--
-- Guarded by src/db/guardMustChangePassword.sqltest.ts.

/**
 * يعيد معرّف المستخدم صاحب الطلب من مطالبات JWT، أو null إن لم يكن هناك مستخدم.
 *
 * Reads the claim GUC instead of calling `auth.uid()` so roles without usage
 * on schema `auth` (company_service) can run triggers that ask who is calling.
 */
create or replace function public.request_user_id()
returns uuid
language sql
stable
security invoker
set search_path = public
as $$
  select nullif(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', ''
  )::uuid
$$;

-- `anon` keeps execute like `auth.uid()`: the companies triggers fire for any
-- role that reaches an update, and a refused anon write must fail on the
-- platform column guard, not on calling this function.
revoke all on function public.request_user_id() from public;
grant execute on function public.request_user_id()
  to anon, authenticated, company_service, service_role;

/**
 * يمنع المستخدم غير المخوّل من تعديل حقول الربط والتعطيل في ملفه الشخصي،
 * ويمنع أي مستخدم من مسح علامة تغيير كلمة المرور عن نفسه.
 */
create or replace function public.guard_profile_self_update()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := public.request_user_id();
begin
  if v_uid = old.id and not public.has_permission(v_uid, 'users.update') then
    new.tenant_id  := old.tenant_id;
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
 * يمنع تغيير إعدادات النسخ الاحتياطي لشركة إلا لمن يملك صلاحية settings.backup.
 */
create or replace function public.companies_backup_settings_protect()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := public.request_user_id();
begin
  if (new.backup_daily_enabled is distinct from old.backup_daily_enabled) or
     (new.backup_weekly_enabled is distinct from old.backup_weekly_enabled) then
    if v_uid is not null
       and not public.has_permission(v_uid, 'settings.backup') then
      raise exception 'Forbidden: missing permission settings.backup';
    end if;
  end if;
  return new;
end;
$$;
