-- 343_mfa_recovery_codes.sql
--
-- يضيف جدولي رموز الاسترداد لالتحقق بخطوتين: `mfa_recovery_codes` لموظفي
-- الشركة والمستأجرين، و`platform_mfa_recovery_codes` لمشرفي المنصة. يخزّن
-- كلاهما بصمة الرمز (HMAC-SHA256) لا نصّه الصريح، ويكتب وقت الاستهلاك في
-- `used_at` ليبقى الرمز صالحاً مرة واحدة فقط.
--
-- Why:
--   - A user who loses the authenticator is locked out: migration 342 makes
--     `current_company_id()` return null for an `authenticated` session below
--     `aal2` whose user owns a verified factor, so that session sees no
--     company row at all. A recovery code is the only way back in.
--   - Only the HMAC is stored. The pepper (`MFA_RECOVERY_CODE_PEPPER`) lives in
--     a server-only env var, so a database dump on its own does not let anyone
--     brute-force an 8-character code.
--   - `used_at` is what makes a code one-use. The redeem is a single
--     `update … where used_at is null returning id`, so two concurrent
--     redemptions cannot both win the same row.
--   - `mfa_recovery_codes` is company-scoped: a code issued at company A never
--     unlocks a user on company B's host, and the policy compares against the
--     hoisted `current_company_id()`.
--   - `platform_mfa_recovery_codes` has no `company_id`: it belongs to the
--     platform, like `platform_admins`, and unlike that table it is closed to
--     every API role — only `service_role` reaches it.
--   - REVOKE before GRANT: Supabase's default privileges hand ALL on every new
--     public table to `anon` and `authenticated`, and migration 254's default
--     privileges hand SELECT/INSERT/UPDATE/DELETE to `company_service`. The
--     browser client gets no grant on either table, so a stolen access token
--     cannot read or write recovery codes through PostgREST.
--
-- Rollback:
--   drop table if exists public.mfa_recovery_codes;
--   drop table if exists public.platform_mfa_recovery_codes;

------------------------------------------------------------
-- 1. mfa_recovery_codes — company-scoped recovery codes
------------------------------------------------------------

create table if not exists public.mfa_recovery_codes (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  user_id    uuid not null references auth.users(id) on delete cascade,
  code_hash  text not null,
  created_at timestamptz not null default now(),
  used_at    timestamptz,
  -- One row per code per user per company. Regenerating the set replaces every
  -- row, so a duplicate hash can only mean the same code was issued twice.
  constraint mfa_recovery_codes_company_user_hash_unique unique (company_id, user_id, code_hash)
);

-- The consume query and the "delete every code of this user" step both filter
-- by user alone, so they need an index that does not start with company_id.
create index if not exists mfa_recovery_codes_user_idx
  on public.mfa_recovery_codes (user_id);

alter table public.mfa_recovery_codes enable row level security;
alter table public.mfa_recovery_codes force row level security;

revoke all on public.mfa_recovery_codes
  from public, anon, authenticated, company_service, service_role;
grant select, insert, update, delete on public.mfa_recovery_codes to company_service;
grant all on public.mfa_recovery_codes to service_role;

drop policy if exists mfa_recovery_codes_select_company on public.mfa_recovery_codes;
create policy mfa_recovery_codes_select_company on public.mfa_recovery_codes
  for select to authenticated, company_service
  using (company_id = (select public.current_company_id()));

drop policy if exists mfa_recovery_codes_insert_company on public.mfa_recovery_codes;
create policy mfa_recovery_codes_insert_company on public.mfa_recovery_codes
  for insert to authenticated, company_service
  with check (company_id = (select public.current_company_id()));

drop policy if exists mfa_recovery_codes_update_company on public.mfa_recovery_codes;
create policy mfa_recovery_codes_update_company on public.mfa_recovery_codes
  for update to authenticated, company_service
  using (company_id = (select public.current_company_id()))
  with check (company_id = (select public.current_company_id()));

drop policy if exists mfa_recovery_codes_delete_company on public.mfa_recovery_codes;
create policy mfa_recovery_codes_delete_company on public.mfa_recovery_codes
  for delete to authenticated, company_service
  using (company_id = (select public.current_company_id()));

drop policy if exists mfa_recovery_codes_service_role_all on public.mfa_recovery_codes;
create policy mfa_recovery_codes_service_role_all on public.mfa_recovery_codes
  for all to service_role
  using (true)
  with check (true);

------------------------------------------------------------
-- 2. platform_mfa_recovery_codes — platform-scoped recovery codes
------------------------------------------------------------

create table if not exists public.platform_mfa_recovery_codes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  code_hash  text not null,
  created_at timestamptz not null default now(),
  used_at    timestamptz,
  constraint platform_mfa_recovery_codes_user_hash_unique unique (user_id, code_hash)
);

create index if not exists platform_mfa_recovery_codes_user_idx
  on public.platform_mfa_recovery_codes (user_id);

alter table public.platform_mfa_recovery_codes enable row level security;
alter table public.platform_mfa_recovery_codes force row level security;

-- Closed to every API role except `service_role`: a super admin's recovery
-- codes are issued and redeemed only through the platform's own server path,
-- never through a browser client or a company-scoped service token.
revoke all on public.platform_mfa_recovery_codes
  from public, anon, authenticated, company_service, service_role;
grant all on public.platform_mfa_recovery_codes to service_role;

drop policy if exists platform_mfa_recovery_codes_service_role_all on public.platform_mfa_recovery_codes;
create policy platform_mfa_recovery_codes_service_role_all on public.platform_mfa_recovery_codes
  for all to service_role
  using (true)
  with check (true);
