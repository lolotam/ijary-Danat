-- ترحيل 364: مطابقة صلاحية تعيين الدور قبل فحص حد الموظفين (issue #33).
-- Migration 364: role-grant authorization runs before the staff limit (#33).
--
-- بالعربية: يستبدل هذا الملف جسم الدالة `public.tg_enforce_staff_limit_on_user_role()`
-- (من الترحيل 323) دون تغيير توقيعها ولا ترتيب مشغّل `company_staff_limit_user_role`.
-- المشغّل `BEFORE INSERT` يعمل قبل فحص سياسة RLS `WITH CHECK`، فكان يرفع
-- `LIMIT_STAFF` (P0001) لمستدعٍ غير مخوّل عند بلوغ `max_staff_users` بدلاً من
-- رفض RLS الموحّد (42501) الذي يمنحه `user_roles_insert_permitted` (الترحيل 256).
-- أُضيفت بوابة على مسار `INSERT` لهوية `authenticated` تطابق كامل شروط السياسة:
-- وجود سياق الشركة الحالية وتطابق الشركة الفعلية للصف (`coalesce(new.company_id,
-- current_company_id())`) معه، وصلاحية `users.update`،
-- وشرط `has_role(..., 'admin')` عند منح دور `admin`. عند فشل أي شرط تعيد الدالة
-- `new` بلا فحص وجود ملف ولا عدّ موظفين، فيترك الإدراج لرفض RLS والحراس القائمة
-- (مثل `user_roles_protect_owner_tenant_role` من 358) فلا يتسرّب `LIMIT_STAFF`
-- ولا وجود المستخدم. تبقى هوية المتصل الفعلية بأسبقية 358 (GUC الدور ثم ادعاء
-- JWT ثم `session_user`) لا `current_user` الذي يساوي مالك الدالة داخل
-- `security definer`. لا يتغير إنفاذ السقف للمستدعي المخوّل ولا لـ
-- `company_service` ولا للمسارات الأخرى ولا مسار `UPDATE`.
--
-- English: migration 323 attached `company_staff_limit_user_role` to
-- `user_roles`; a `BEFORE INSERT` trigger runs before the RLS `WITH CHECK`, so
-- at `max_staff_users` an unpermitted `authenticated` caller saw `LIMIT_STAFF`
-- (`P0001`) instead of the uniform row-level-security denial (`42501`) that
-- `user_roles_insert_permitted` (migration 256) gives. The new gate mirrors
-- every predicate of that policy — company context present and the effective
-- row company (`coalesce(new.company_id, current_company_id())`) matching it,
-- `users.update`, and `has_role(..., 'admin')` when the new
-- row grants `'admin'` — and returns `new` when any fails, before any profile
-- probe or staff count, leaving the rejection to RLS and the existing guards.
-- Caller identity uses the migration 358 role-GUC-then-JWT-claim-then-
-- `session_user` precedence, never `current_user` (the function owner inside a
-- definer). Enforcement is unchanged for permitted callers, `company_service`,
-- non-INSERT paths, and the UPDATE path. No trigger is dropped or recreated,
-- and no other object is touched.
--
-- Rollback notes (restore migration 323 definition):
-- Re-apply the `create or replace function public.tg_enforce_staff_limit_on_user_role()`
-- statement from `323_company_limits.sql` (body with only
-- `v_company_id uuid := coalesce(new.company_id, public.current_company_id());`
-- and `set search_path = public`). The trigger `company_staff_limit_user_role`
-- is untouched by this migration, so it keeps firing. Recreating the function
-- in place keeps the `EXECUTE` revokes from `public, anon, authenticated,
-- company_service, service_role` made here; restore 323's narrower grants only
-- through an explicit re-grant.

begin;

-- Fail fast on the function lock rather than queuing behind live traffic.
set local lock_timeout = '5s';

/**
 * يفرض حد الموظفين عند منح دور موظف لمستخدم يملك ملفاً نشطاً في الشركة، بعد
 * التحقق من أن المستدعي المخوّل عبر `authenticated` يستوفي شروط سياسة
 * `user_roles_insert_permitted` كاملة.
 *
 * The `BEFORE INSERT` trigger runs before RLS `WITH CHECK`; without the gate an
 * unauthorized `authenticated` caller at `max_staff_users` would get
 * `LIMIT_STAFF` instead of the uniform RLS denial. Unpermitted inserts return
 * `new` untouched — no profile existence probe and no staff count — so RLS and
 * the existing guards answer them, and permitted callers (including
 * `company_service`) keep the ceiling. Caller identity uses the migration 358
 * precedence (role GUC, then JWT claim, then `session_user`), never
 * `current_user`, which is always the function owner inside a definer.
 */
create or replace function public.tg_enforce_staff_limit_on_user_role()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Same precedence as `public.current_company_id()` and the migration 358
  -- guards: role GUC, then the JWT claim, then `session_user`. Malformed token
  -- JSON raises here on purpose so an unreadable token fails closed.
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  v_eff_role text := coalesce(
    nullif(nullif(current_setting('role', true), 'none'), ''),
    nullif(v_jwt_role, ''),
    session_user
  );
  v_context_company uuid := (select public.current_company_id());
  v_company_id uuid := coalesce(new.company_id, v_context_company);
  v_uid uuid;
begin
  if new.role in ('admin', 'accountant', 'collector', 'readonly') and (
    tg_op = 'INSERT'
    or old.role not in ('admin', 'accountant', 'collector', 'readonly')
    or old.company_id is distinct from new.company_id
    or old.user_id is distinct from new.user_id
  ) then
    -- Mirror `user_roles_insert_permitted` (migration 256) for the
    -- `authenticated` INSERT path only. Returning `new` here skips both the
    -- profile probe and the count so an unpermitted caller receives the same
    -- RLS denial whatever the target is; the UPDATE path and every other role
    -- (including `company_service`) fall straight through to enforcement.
    if tg_op = 'INSERT' and v_eff_role = 'authenticated' then
      v_uid := (select auth.uid());
      if v_context_company is null
         or v_company_id is distinct from v_context_company
         or not public.has_permission(v_uid, 'users.update')
         or (
           new.role = 'admin'::public.app_role
           and not public.has_role(v_uid, 'admin'::public.app_role)
         ) then
        return new;
      end if;
    end if;

    perform public.enforce_staff_limit(v_company_id, new.user_id, true);
  end if;

  return new;
end;
$$;

revoke all on function public.tg_enforce_staff_limit_on_user_role()
  from public, anon, authenticated, company_service, service_role;

commit;
