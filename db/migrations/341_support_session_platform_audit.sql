-- 341: a support session's actions are also written to the platform audit log.
--
-- FR-071 asks that every action taken in a support session is recorded under
-- the super admin's identity in both the company's audit log and the platform
-- audit log. Migration 330 made `write_audit()` name the impersonator in
-- `audit_logs`, but nothing reached `platform_audit_log`: the quickstart
-- Phase 5 local check (2026-11-28) created a property in a support session and
-- found it only in the company's log.
--
-- `write_audit()` is the one place every audited company action passes
-- through, so it now writes the platform row in the same transaction as the
-- company row. The two rows carry the same action, entity and before/after
-- values, so the platform log shows nothing the company log does not already
-- hold. Outside a support session the function behaves exactly as in 330.

------------------------------------------------------------
-- 1. write_audit() mirrors support-session actions
------------------------------------------------------------

/**
 * يوثّق حدثاً في سجل التدقيق مع اشتقاق الشركة والفاعل وبيانات الطلب بشكل آمن،
 * ويسجّل معرّف مشرف المنصة كفاعل عند وجود ادعاء `impersonator` في جلسة الدعم،
 * ويكتب الحدث نفسه في سجل تدقيق المنصة أثناء جلسة الدعم.
 *
 * `authenticated` and `company_service` always bind to `current_company_id()`.
 * Trusted `service_role`/superuser triggers may derive `company_id` from the
 * actor's profile, JSON payload, or target entity row when no request claim exists.
 * The `impersonator` claim is only ever set by the platform when it signs a
 * support-session token, and `current_company_id()` refuses an ended or
 * expired session, so a row reaches the platform log only for a live session.
 */
create or replace function public.write_audit(
  p_action text,
  p_entity_type text,
  p_entity_id uuid,
  p_before jsonb default null,
  p_after jsonb default null,
  p_result text default 'success',
  p_error_code text default null,
  p_actor_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_claims jsonb := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
  v_headers jsonb := coalesce(
    nullif(current_setting('request.headers', true), '')::jsonb,
    '{}'::jsonb
  );
  v_eff_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(v_claims ->> 'role', ''),
    auth.role(),
    ''
  );
  v_trusted boolean := v_eff_role = 'service_role' or coalesce(v_claims ->> 'role', '') = 'service_role';
  v_actor_id uuid := auth.uid();
  v_impersonator_claim text := nullif(btrim(coalesce(v_claims ->> 'impersonator', '')), '');
  v_impersonator_id uuid;
  v_company_id uuid := public.current_company_id();
  v_actor_label text;
  v_role text;
  v_ip text;
  v_request_id text;
  v_id uuid;
  v_cand text;
begin
  if v_actor_id is null
     and coalesce(v_claims ->> 'sub', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    v_actor_id := (v_claims ->> 'sub')::uuid;
  end if;

  if v_impersonator_claim is not null
     and v_impersonator_claim ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    v_impersonator_id := v_impersonator_claim::uuid;
    v_actor_id := v_impersonator_id;
  end if;

  if v_trusted and p_actor_id is not null then
    v_actor_id := p_actor_id;
  end if;

  if v_company_id is null and v_eff_role not in ('authenticated', 'company_service') then
    if v_actor_id is not null then
      select p.company_id into v_company_id from public.profiles p where p.id = v_actor_id;
    end if;

    if v_company_id is null then
      v_cand := coalesce(p_after ->> 'company_id', p_before ->> 'company_id');
      if coalesce(v_cand, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        v_company_id := v_cand::uuid;
      end if;
    end if;

    if v_company_id is null and p_entity_id is not null then
      case lower(coalesce(p_entity_type, ''))
        when 'company', 'companies' then v_company_id := p_entity_id;
        when 'invoice', 'invoices' then select company_id into v_company_id from public.invoices where id = p_entity_id;
        when 'payment', 'payments' then select company_id into v_company_id from public.payments where id = p_entity_id;
        when 'contract', 'contracts' then select company_id into v_company_id from public.contracts where id = p_entity_id;
        when 'deposit', 'deposits' then select company_id into v_company_id from public.deposits where id = p_entity_id;
        when 'refund', 'refunds' then select company_id into v_company_id from public.refunds where id = p_entity_id;
        when 'partial_payment', 'partial_payments' then select company_id into v_company_id from public.partial_payments where id = p_entity_id;
        when 'insurance_payment', 'insurance_payments' then select company_id into v_company_id from public.insurance_payments where id = p_entity_id;
        when 'contract_closeout', 'contract_closeouts' then select company_id into v_company_id from public.contract_closeouts where id = p_entity_id;
        when 'tenant', 'tenants' then select company_id into v_company_id from public.tenants where id = p_entity_id;
        when 'property', 'properties' then select company_id into v_company_id from public.properties where id = p_entity_id;
        when 'unit', 'units' then select company_id into v_company_id from public.units where id = p_entity_id;
        when 'commercial_brands' then select company_id into v_company_id from public.commercial_brands where id = p_entity_id;
        when 'option_list_item', 'option_list_items' then select company_id into v_company_id from public.option_list_items where id = p_entity_id;
        else null;
      end case;
    end if;
  end if;

  if v_company_id is null then
    raise exception 'COMPANY_REQUIRED: write_audit requires company context'
      using errcode = '42501';
  end if;

  if v_impersonator_id is not null then
    select pa.full_name
      into v_actor_label
      from public.platform_admins pa
     where pa.user_id = v_impersonator_id;
    v_role := 'platform_admin';
  elsif v_actor_id is not null then
    select coalesce(p.username::text, p.display_name, p.email::text)
      into v_actor_label
      from public.profiles p
     where p.id = v_actor_id
       and p.company_id = v_company_id;

    select string_agg(ur.role::text, ',' order by ur.role::text)
      into v_role
      from public.user_roles ur
     where ur.user_id = v_actor_id
       and ur.company_id = v_company_id;
  end if;

  v_actor_label := coalesce(
    v_actor_label,
    v_claims -> 'user_metadata' ->> 'username',
    v_claims ->> 'email',
    case when v_actor_id is null then 'system' end
  );
  v_role := coalesce(
    v_role,
    case when v_trusted and p_actor_id is not null then null else v_claims ->> 'role' end,
    case when v_actor_id is null then 'system' end
  );

  v_ip := coalesce(
    case when v_trusted then nullif(trim(v_headers ->> 'x-danat-client-ip'), '') end,
    nullif(trim(split_part(coalesce(v_headers ->> 'x-forwarded-for', v_headers ->> 'cf-connecting-ip', ''), ',', 1)), '')
  );
  v_request_id := coalesce(v_headers ->> 'x-request-id', v_headers ->> 'x-correlation-id');

  insert into public.audit_logs (
    company_id, actor_id, actor_label, role, action, entity_type, entity_id,
    method, path, ip, user_agent, correlation_id,
    before, after, result, error_code
  ) values (
    v_company_id,
    v_actor_id,
    v_actor_label,
    v_role,
    p_action,
    p_entity_type,
    p_entity_id,
    coalesce(v_headers ->> 'x-http-method', v_headers ->> 'x-forwarded-method'),
    coalesce(
      case when v_trusted then nullif(trim(v_headers ->> 'x-danat-request-path'), '') end,
      v_headers ->> 'x-forwarded-uri',
      v_headers ->> 'x-original-url'
    ),
    v_ip,
    v_headers ->> 'user-agent',
    v_request_id,
    p_before,
    p_after,
    p_result,
    p_error_code
  )
  returning id into v_id;

  -- The platform row is written by the function's owner, so the caller needs
  -- no insert grant on the platform log, and both rows commit or roll back
  -- together with the action they describe.
  if v_impersonator_id is not null then
    insert into public.platform_audit_log (
      actor_id, company_id, action, entity, entity_id, before, after, ip, request_id
    ) values (
      v_impersonator_id,
      v_company_id,
      p_action,
      coalesce(nullif(p_entity_type, ''), 'unknown'),
      p_entity_id::text,
      p_before,
      p_after,
      v_ip,
      v_request_id
    );
  end if;

  return v_id;
end;
$$;

revoke execute on function public.write_audit(text, text, uuid, jsonb, jsonb, text, text, uuid) from public, anon;
grant execute on function public.write_audit(text, text, uuid, jsonb, jsonb, text, text, uuid)
  to authenticated, company_service, service_role;
