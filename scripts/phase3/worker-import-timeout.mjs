import { setTimeout as delay } from "node:timers/promises";
import { importDigest, importTimeoutHeader, readImportScope } from "./worker-import-request.mjs";
import { localApi, localDatabase } from "./worker-safety.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const proofHeader = "x-p3-sc006-hook";
export const importTimeoutMs = 45_000;

/** ينتظر جوابًا لا يصدر إلا من خطاف PostgREST المحمّل في قاعدة الاختبار. */
async function waitForHook() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const deadline = performance.now() + 10_000;
  do {
    try {
      const response = await fetch(`${localApi}/rest/v1/companies?select=id&limit=1`, {
        headers: { apikey: key, authorization: `Bearer ${key}`, [proofHeader]: "probe" },
        redirect: "error",
        signal: AbortSignal.timeout(1000),
      });
      const ready = response.ok && response.headers.get(proofHeader) === "ready";
      await response.body?.cancel();
      if (ready) return;
    } catch {
      // لا تطبع الشبكة تفاصيل الطلب أو الرد عند انتظار تحميل الخطاف.
    }
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error("SC-006_TIMEOUT_HOOK_NOT_READY");
}

/** يثبت المهلة من داخل عبارتي الكتابة الفعليتين، دون تعديل أدوار التطبيق أو مهلاتها العامة. */
export async function installImportTimeout(db, { alpha, beta, batch, fairnessNotice }) {
  const target = localDatabase();
  const scope = readImportScope(JSON.stringify(batch.requestScope));
  if (
    !scope ||
    scope.prefix !== batch.prefix ||
    scope.requestedBy !== alpha.userId ||
    process.env.PHASE3_SC006_TIMEOUT !== "45s" ||
    db.host !== target.host ||
    Number(db.port) !== target.port ||
    db.database !== target.database ||
    db.user !== target.user ||
    ![alpha.companyId, beta.companyId, batch.id, fairnessNotice.id].every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    alpha.companyId === beta.companyId ||
    !/^p3worker-[a-f0-9]{12}-a-import-$/u.test(batch.prefix)
  )
    throw new Error("SC-006_TIMEOUT_SCOPE");

  await db.query(`
    do $guard$
    begin
      if exists (
        select 1 from pg_db_role_setting s
        join pg_roles r on r.oid = s.setrole and r.rolname = 'authenticator'
        cross join lateral unnest(s.setconfig) as entry(value)
        where (s.setdatabase = 0 or s.setdatabase = (select oid from pg_database where datname = current_database()))
          and split_part(entry.value, '=', 1) = 'pgrst.db_pre_request'
      ) then raise exception 'SC-006_TIMEOUT_EXISTING_HOOK'; end if;
    end;
    $guard$;

    create function public.p3_sc006_pre_request() returns void
    language plpgsql security invoker set search_path = pg_catalog, public as $hook$
    declare
      route text := current_setting('request.path', true);
      verb text := current_setting('request.method', true);
      cid uuid;
    begin
      if current_user = 'service_role' and route = '/companies' and verb = 'GET'
        and current_setting('request.headers', true)::jsonb ->> '${proofHeader}' = 'probe'
      then
        perform set_config('response.headers', '[{"${proofHeader}":"ready"}]', true);
      end if;
      if current_user <> 'company_service' then return; end if;

      if (verb = 'POST' and route = '/rpc/bulk_import_phase6') or
         (verb = 'PATCH' and route = '/notifications') then
        cid := public.current_company_id();
        if verb = 'POST' and cid = '${alpha.companyId}'::uuid
          and encode(sha256(convert_to(
            coalesce(current_setting('request.headers', true)::jsonb ->> '${importTimeoutHeader}', ''), 'UTF8'
          )), 'hex') = '${importDigest(scope.token)}'
          and exists (
            select 1 from public.job_requests j
            where j.company_id = cid and j.kind = 'import.run' and j.status = 'running'
              and j.requested_by = '${scope.requestedBy}'::uuid
              and j.payload ->> 'uploadId' = '${batch.id}'
          ) then
          perform set_config('statement_timeout', '${importTimeoutMs}ms', true);
          perform set_config('p3_sc006.scope', 'alpha-import', true);
        elsif verb = 'PATCH' and cid = '${beta.companyId}'::uuid then
          perform set_config('p3_sc006.beta_timeout', current_setting('statement_timeout'), true);
        end if;
      end if;
    end;
    $hook$;

    create function public.p3_sc006_assert_alpha() returns trigger
    language plpgsql security invoker set search_path = pg_catalog, public as $alpha$
    begin
      if exists (
        select 1 from p3_new_contracts n where n.company_id = '${alpha.companyId}'::uuid
          and starts_with(n.code, '${batch.prefix}')
      ) and (
        current_setting('p3_sc006.scope', true) is distinct from 'alpha-import' or
        (select setting::int from pg_settings where name = 'statement_timeout') is distinct from ${importTimeoutMs}
      ) then raise exception 'SC-006_TIMEOUT_ALPHA_NOT_APPLIED'; end if;
      return null;
    end;
    $alpha$;
    create trigger p3_sc006_assert_alpha after insert on public.contracts
      referencing new table as p3_new_contracts for each statement execute function public.p3_sc006_assert_alpha();

    create function public.p3_sc006_assert_beta() returns trigger
    language plpgsql security invoker set search_path = pg_catalog, public as $beta$
    begin
      if new.company_id = '${beta.companyId}'::uuid and new.id = '${fairnessNotice.id}'::uuid
        and new.state = 'sent' and (
          coalesce(current_setting('p3_sc006.scope', true), '') <> '' or
          current_setting('p3_sc006.beta_timeout', true) is distinct from current_setting('statement_timeout')
        ) then raise exception 'SC-006_TIMEOUT_BETA_CHANGED'; end if;
      return new;
    end;
    $beta$;
    create trigger p3_sc006_assert_beta before update of state on public.notifications
      for each row execute function public.p3_sc006_assert_beta();

    alter role authenticator in database postgres set pgrst.db_pre_request = 'public.p3_sc006_pre_request';
    notify pgrst, 'reload config';
  `);
  await waitForHook();
}
