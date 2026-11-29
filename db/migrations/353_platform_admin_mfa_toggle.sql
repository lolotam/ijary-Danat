-- 353_platform_admin_mfa_toggle.sql
--
-- يتيح لمشرف المنصة إيقاف أو تشغيل التحقق بخطوتين (TOTP) من صفحة الإعدادات.
--
-- Adds `mfa_enabled` (default true, preserving existing behaviour for every
-- admin) and updates `is_platform_admin()` so an active admin row is accepted
-- when either the session holds `aal2` OR the admin's `mfa_enabled` flag is
-- false. No new privileges are granted; `mfa_enabled` is mutated only via the
-- `service_role` server functions.
--
-- Down / Rollback: re-run the `create or replace function public.is_platform_admin()`
-- body from `317_platform_admins.sql`, then
-- `alter table public.platform_admins drop column if exists mfa_enabled;`.

alter table public.platform_admins
  add column if not exists mfa_enabled boolean not null default true;

/**
 * يحدّد ما إذا كان المستدعي مشرفاً للمنصة: صف نشط في `platform_admins` مع
 * ادعاء `aal2` أو إيقاف التحقق بخطوتين (`mfa_enabled = false`) في صفه.
 *
 * By default `mfa_enabled` is true so GoTrue's `aal2` claim is required. When
 * an admin explicitly turns two-step verification off, `mfa_enabled = false`
 * lets their active row pass with an `aal1` password-only session. Reading the
 * flag in the same `exists` keeps one table lookup and fails closed when the
 * row is missing or inactive.
 *
 * The claim is read from `request.jwt.claims` rather than `auth.jwt()` because
 * the SQL test database (Postgres 15) does not define `auth.jwt()`.
 */
create or replace function public.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
      from public.platform_admins pa
     where pa.user_id = auth.uid()
       and pa.is_active
       and (
         not pa.mfa_enabled
         or coalesce(
              nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'aal',
              ''
            ) = 'aal2'
       )
  );
$$;
