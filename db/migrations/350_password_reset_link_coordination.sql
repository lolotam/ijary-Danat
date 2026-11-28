-- 350_password_reset_link_coordination.sql
--
-- يربط استعادة كلمة المرور بالرابط المرسل بالبريد (جدول 314) بتسلسل الرمز: استهلاك
-- الرابط ذرّياً تحت قفل المستخدم نفسه مع حجز «قيد التنفيذ»، والتراجع عنه بعد رفض
-- قاطع من GoTrue.
--
-- Depends on 314 (`password_reset_tokens`), 345 (`password_reset_codes`,
-- `password_reset_inflight`) and 348 (lock, hold and reservation helpers).
--
-- Why:
--   - D6/D7: the link and the code are two credentials for one recovery. The
--     link consume takes the same per-user lock and reservation as the code
--     consume, so two recoveries of one user never both reach the GoTrue update.
--   - A definitive GoTrue refusal (password policy) must not burn the link the
--     person just used: `unconsume_password_reset_token` reopens that one link
--     by compare-and-set on the `used_at` its consume wrote, and only when no
--     reset of the user succeeded since. The other links and codes the consume
--     invalidated stay closed.
--   - Every password change (reset by code or link, the signed-in change, the
--     forced first-sign-in change, a staff or super-admin password set) calls
--     `revoke_password_reset_credentials`: it closes the user's open links AND
--     code requests and logs a 'reset' event, so no credential issued before
--     the change, and no earlier consume, can be reopened or used after it.
--
-- Rollback:
--   drop function if exists public.revoke_password_reset_credentials(uuid);
--   drop function if exists public.unconsume_password_reset_token(uuid);
--   drop function if exists public.consume_password_reset_token(text);

/*
 * يستهلك رابط استعادة كلمة المرور المرسل بالبريد ذرّياً تحت قفل المستخدم نفسه،
 * ويُبطل بقية روابط المستخدم ورموزه المفتوحة ويحجز الاستعادة قيد التنفيذ (D6/D7).
 *
 * Status: 'ok' | 'invalid' | 'expired' | 'consumed' | 'held'. The token is found by its
 * hash (unique index of migration 314); RLS limits it to the request company.
 * The reservation is owned by the token id. A link of a user no longer active
 * in this company reads 'invalid'.
 */
create or replace function public.consume_password_reset_token(p_token_hash text)
returns table (status text, user_id uuid, token_id uuid)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_tokens%rowtype;
begin
  select t.user_id into v_user
    from public.password_reset_tokens t
   where t.token_hash = p_token_hash and t.company_id = v_company;
  if v_user is null then
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  perform public.lock_password_reset_user('company', v_user);
  if not exists (
    select 1 from public.profiles p
     where p.company_id = v_company and p.id = v_user and p.is_active
  ) then
    return query select 'invalid'::text, null::uuid, null::uuid;
    return;
  end if;
  if public.password_reset_held(v_user) then
    return query select 'held'::text, null::uuid, null::uuid;
    return;
  end if;

  select * into v_row
    from public.password_reset_tokens t
   where t.token_hash = p_token_hash and t.company_id = v_company
   for update;
  if v_row.used_at is not null then
    return query select 'consumed'::text, null::uuid, null::uuid;
    return;
  end if;
  if v_row.expires_at <= now() then
    return query select 'expired'::text, null::uuid, null::uuid;
    return;
  end if;

  update public.password_reset_tokens t
     set used_at = now()
   where t.company_id = v_row.company_id and t.user_id = v_row.user_id and t.used_at is null;
  update public.password_reset_codes c
     set consumed_at = now()
   where c.company_id = v_row.company_id and c.user_id = v_row.user_id and c.consumed_at is null;
  perform public.begin_password_reset_inflight(v_row.user_id, v_row.id);
  return query select 'ok'::text, v_row.user_id, v_row.id;
end;
$$;

/*
 * يعيد فتح رابط استُهلك للتو حين يرفض GoTrue كلمة المرور الجديدة رفضاً قاطعاً،
 * ليستعمله الشخص ثانية داخل مدة صلاحيته. يعيد true إن أُعيد الفتح.
 *
 * Compare-and-set: only a row still used, unexpired, and with no reset of the
 * same user logged since its `used_at`. The caller releases the in-flight
 * reservation separately, after this returns.
 */
create or replace function public.unconsume_password_reset_token(p_token_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
  v_user uuid;
  v_row public.password_reset_tokens%rowtype;
begin
  select t.user_id into v_user
    from public.password_reset_tokens t
   where t.id = p_token_id and t.company_id = v_company;
  if v_user is null then
    return false;
  end if;
  perform public.lock_password_reset_user('company', v_user);

  select * into v_row
    from public.password_reset_tokens t
   where t.id = p_token_id and t.company_id = v_company
   for update;
  if v_row.used_at is null or v_row.expires_at <= now() then
    return false;
  end if;
  if exists (
    select 1 from public.password_reset_events e
     where e.company_id = v_company and e.kind = 'reset'
       and e.account_key = v_user::text and e.created_at >= v_row.used_at
  ) then
    return false;
  end if;

  update public.password_reset_tokens t
     set used_at = null
   where t.id = v_row.id and t.used_at = v_row.used_at;
  return true;
end;
$$;

/*
 * يُبطل كل روابط الاستعادة ورموزها المفتوحة لمستخدم في شركة الطلب بعد أي تغيير
 * لكلمة مروره، ويسجّل حدث 'reset' كي لا يُعاد فتح استهلاك أقدم.
 *
 * Runs under the user lock, so it serializes with every consume and unconsume
 * of the same user. A row already consumed or used is left as it is; the
 * 'reset' event is what makes `unconsume_password_reset_code` and
 * `unconsume_password_reset_token` refuse it from now on.
 */
create or replace function public.revoke_password_reset_credentials(p_user_id uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_company uuid := (select public.current_company_id());
begin
  if v_company is null or p_user_id is null then
    return;
  end if;
  perform public.lock_password_reset_user('company', p_user_id);
  insert into public.password_reset_events (company_id, kind, account_key)
  values (v_company, 'reset', p_user_id::text);
  update public.password_reset_tokens t
     set expires_at = now()
   where t.company_id = v_company and t.user_id = p_user_id
     and t.used_at is null and t.expires_at > now();
  update public.password_reset_codes c
     set consumed_at = now()
   where c.company_id = v_company and c.user_id = p_user_id and c.consumed_at is null;
end;
$$;

revoke execute on function public.consume_password_reset_token(text) from public, anon, authenticated;
revoke execute on function public.unconsume_password_reset_token(uuid) from public, anon, authenticated;
grant execute on function public.consume_password_reset_token(text) to company_service;
grant execute on function public.unconsume_password_reset_token(uuid) to company_service;
revoke execute on function public.revoke_password_reset_credentials(uuid) from public, anon, authenticated;
grant execute on function public.revoke_password_reset_credentials(uuid) to company_service;
