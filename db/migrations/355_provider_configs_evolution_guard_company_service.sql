-- 355_provider_configs_evolution_guard_company_service.sql
--
-- يفصل فحص `auth.uid()` داخل `tg_provider_configs_guard_evolution_row` إلى جملة `IF`
-- متداخلة لأدوار المتصفح فقط حتى لا يفشل `company_service` عند الكتابة في `provider_configs`.
--
-- Migration 345 (`db/migrations/345_password_reset_codes.sql`) defined
-- `public.tg_provider_configs_guard_evolution_row()` as `security invoker` with
-- `set search_path = public`, and placed the role check and the
-- `(select auth.uid())` / `has_permission` lookup in the same `IF` expression.
-- PL/pgSQL plans the entire `IF` expression under the caller's role, so when
-- `company_service` (which has no `USAGE` privilege on schema `auth`) inserts
-- or updates any `provider_configs` row, Postgres fails with:
--   `permission denied for schema auth`
--
-- Splitting the `auth.uid()` / `has_permission` check into a nested `IF` inside
-- `if coalesce(v_role, '') in ('anon', 'authenticated') ...` ensures Postgres
-- only plans the `auth` schema access for `anon` and `authenticated` callers,
-- while keeping the function `security invoker` with `set search_path = public`
-- and leaving the existing trigger from migration 345 untouched.
--
-- Rollback:
--   Re-apply the `tg_provider_configs_guard_evolution_row()` definition from
--   `db/migrations/345_password_reset_codes.sql`.

-- يمنع أدوار المتصفح من إنشاء أو تعديل أو حذف صف `evolution_api` في `provider_configs` إلا لمن يملك صلاحيتَي `settings.integrations` و`users.update` معاً (D1)، دون تقييم `auth.uid()` لأدوار الخادم مثل `company_service`.
create or replace function public.tg_provider_configs_guard_evolution_row()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
  );
  v_provider text := case when tg_op = 'DELETE' then old.provider::text else new.provider::text end;
begin
  if coalesce(v_role, '') in ('anon', 'authenticated')
     and (v_provider = 'evolution_api'
          or (tg_op = 'UPDATE' and old.provider::text = 'evolution_api'))
  then
    if not (
      coalesce((select public.has_permission((select auth.uid()), 'settings.integrations')), false)
      and coalesce((select public.has_permission((select auth.uid()), 'users.update')), false)
    ) then
      raise exception 'EVOLUTION_SESSION_D1: managing the WhatsApp session needs settings.integrations and users.update'
        using errcode = '42501';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke execute on function public.tg_provider_configs_guard_evolution_row() from public, anon;
