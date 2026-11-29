-- 342_current_company_id_requires_aal2.sql
--
-- يفرض مستوى التحقق الثاني (`aal2`) في `public.current_company_id()` على
-- جلسات `authenticated` الاعتيادية عندما يملك المستخدم عامل تحقق ثنائي موثّقاً
-- في `auth.mfa_factors`، حتى لا يمكن تجاوز التحقق الثنائي عبر استدعاء PostgREST
-- مباشرة برمز `aal1` صادر بعد كلمة المرور فقط.
--
-- Why:
--   - GoTrue MFA enforces TOTP in the UI, but without a database-level check
--     Postgres still serves company-scoped rows to an `aal1` JWT belonging to
--     an MFA-enrolled user.
--   - Support sessions (`impersonation_session` claim, validated against
--     `public.impersonation_sessions`) are intentionally minted at `aal1` and
--     remain exempt.
--   - `auth.mfa_factors` is queried only when `aal <> 'aal2'`, keeping the hot
--     path for verified `aal2` sessions free of extra table lookups.
--   - `company_service`, `service_role`, `anon`, and all other roles are
--     unchanged.
--
-- Rollback:
--   Re-apply `public.current_company_id()` from `330_impersonation_sessions.sql`.

/**
 * يُعيد معرّف الشركة النشطة للمستدعي الحالي أو null عند عدم التحقق أو الإيقاف،
 * ويرفض جلسات `authenticated` الاعتيادية بمستوى `aal1` إذا كان للمستخدم عامل MFA موثّق.
 *
 * Reads `request.jwt.claims` (supported in both Postgres 15 test-db and Postgres 17
 * PostgREST) and checks the active Postgres role GUC first so an `authenticated`
 * caller can never spoof `company_service` or `allow_suspended` claims.
 * When `impersonation_session` is present on an `authenticated` token, resolves
 * the company only if the session is open, unexpired, and targets an active
 * profile of `v_uid` in that same company; anything else fails closed (`null`).
 * On the ordinary `authenticated` path, a token below `aal2` returns `null` when
 * the user owns a verified factor in `auth.mfa_factors` (checked only when not
 * `aal2` so `aal2` requests never touch `auth.mfa_factors`).
 * Returns null for suspended companies unless `company_service` carries `allow_suspended = true`.
 */
create or replace function public.current_company_id()
returns uuid
language plpgsql
stable
security definer
set search_path = public, auth
as $$
declare
  v_claims jsonb := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
  v_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(v_claims ->> 'role', ''),
    auth.role()
  );
  v_uid uuid := auth.uid();
  v_claim_sub text := v_claims ->> 'sub';
  v_claim_company text := v_claims ->> 'company_id';
  v_claim_session text := nullif(btrim(coalesce(v_claims ->> 'impersonation_session', '')), '');
  v_company_id uuid;
  v_allow_suspended boolean := false;
  v_resolved_id uuid;
begin
  if v_role = 'company_service' then
    if coalesce(v_claim_company, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      v_company_id := v_claim_company::uuid;
    else
      return null;
    end if;

    if jsonb_typeof(v_claims -> 'allow_suspended') = 'boolean' then
      v_allow_suspended := (v_claims ->> 'allow_suspended')::boolean;
    end if;
  elsif v_role = 'authenticated' then
    if v_uid is null
       and coalesce(v_claim_sub, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then
      v_uid := v_claim_sub::uuid;
    end if;

    if v_uid is null then
      return null;
    end if;

    if v_claim_session is not null then
      if v_claim_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        return null;
      end if;

      select s.company_id
        into v_company_id
        from public.impersonation_sessions s
        join public.profiles p
          on p.id = s.target_user_id
         and p.company_id = s.company_id
         and p.is_active
       where s.id = v_claim_session::uuid
         and s.target_user_id = v_uid
         and s.ended_at is null
         and s.expires_at > now();
    else
      if coalesce(v_claims ->> 'aal', 'aal1') <> 'aal2'
         and exists (
           select 1
             from auth.mfa_factors f
            where f.user_id = v_uid
              and f.status = 'verified'
         )
      then
        return null;
      end if;

      select p.company_id
        into v_company_id
        from public.profiles p
       where p.id = v_uid
         and p.is_active;
    end if;
  else
    return null;
  end if;

  if v_company_id is null then
    return null;
  end if;

  select c.id
    into v_resolved_id
    from public.companies c
   where c.id = v_company_id
     and (c.status = 'active' or v_allow_suspended);

  return v_resolved_id;
end;
$$;

revoke execute on function public.current_company_id() from public, anon;
grant execute on function public.current_company_id() to authenticated, company_service, service_role;
