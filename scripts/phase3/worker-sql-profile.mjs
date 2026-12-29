import { setTimeout as delay } from "node:timers/promises";
import { requireIsolated } from "./worker-safety.mjs";

const functions = {
  bulk_import_phase6: "import_rpc",
  tg_tenant_child_fill_company_id: "contract_company",
  tg_contract_child_fill_company_id: "contract_unit_company",
  tg_contract_sync_tenant_lifecycle: "tenant_trigger",
  sync_tenant_lifecycle_for: "tenant_sync",
  tg_contract_units_seed_occupies: "occupancy_trigger",
  tg_contract_units_sync_total: "rent_total_trigger",
  tg_contract_units_sync_unit_status: "unit_trigger",
  sync_unit_status_many: "unit_sync_many",
  sync_unit_status_for: "unit_sync_one",
  current_company_id: "company_context",
};

// تُفحص أنماط SQL على الخادم فقط. كل فئة تعدّ العبارات المكتملة، وقد يتضمن زمنها مشغلات وعبارات أخرى.
const statements = {
  import_rpc: String.raw`\mbulk_import_phase6\M`,
  prepare_contracts: String.raw`^select jsonb_agg\(to_jsonb\(rd\)\).*next_contract_code`,
  insert_contracts: String.raw`^insert into public\.contracts\s*\(`,
  resolve_contract_ids: String.raw`^select array_agg\(c\.id\).*from public\.contracts c`,
  insert_contract_units: String.raw`^insert into public\.contract_units\s*\(`,
  insert_insurance: String.raw`^insert into public\.insurance_payments\s*\(`,
  compute_tenant: String.raw`^select public\.compute_tenant_lifecycle\(`,
  update_tenant: String.raw`^update public\.tenants set lifecycle`,
  update_contract_total: String.raw`^update public\.contracts c set monthly_amount`,
  lock_unit: String.raw`^(select status|select \$[0-9]+) from public\.units.*for update`,
  update_unit: String.raw`^update public\.units set status`,
};

const relations = {
  contracts: "contracts",
  contract_units: "contract_units",
  tenants: "tenants",
  units: "units",
  insurance_payments: "insurance_payments",
};

/** يقرأ عدّادات الوظائف الإجرائية في المخطط العام دون أسماء خارج قائمة السماح. */
async function functionSnapshot(db) {
  const {
    rows: [settings],
  } = await db.query("select current_setting('track_functions') as mode");
  if (settings?.mode !== "pl") return null;
  const { rows } = await db.query(
    `select funcname as label, sum(calls) as calls, sum(total_time) as total_ms, sum(self_time) as self_ms
     from pg_stat_user_functions where schemaname = 'public' and funcname = any($1::text[])
     group by funcname`,
    [Object.keys(functions)],
  );
  return { rows };
}

/** يقرأ فئات العبارات دون إرجاع نصها أو معرّفها؛ يفصل الاستدعاء الأعلى عن العبارات المتداخلة. */
async function statementSnapshot(db) {
  const {
    rows: [extension],
  } = await db.query(`select quote_ident(n.nspname) as schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pg_stat_statements' and current_setting('pg_stat_statements.track', true) = 'all'
      and 'pg_stat_statements' = any(regexp_split_to_array(current_setting('shared_preload_libraries'), '\\s*,\\s*'))`);
  if (!extension) return null;
  const {
    rows: [info],
  } = await db.query(
    `select dealloc, stats_reset::text as epoch from ${extension.schema}.pg_stat_statements_info`,
  );
  const { rows } = await db.query(
    `with rules as (
       select * from unnest($1::text[], $2::text[]) with ordinality as r(label, pattern, priority)
     ), normalized as (
       select *, ltrim(regexp_replace(replace(lower(query), '"', ''), '[[:space:]]+', ' ', 'g')) as shape
       from ${extension.schema}.pg_stat_statements
       where dbid = (select oid from pg_database where datname = current_database())
         and userid in (select oid from pg_roles where rolname in ('postgres', 'supabase_admin', 'company_service', 'authenticator'))
     )
     select match.label, sum(s.calls) as calls, sum(s.total_exec_time) as total_ms,
       sum(s.shared_blks_read) as shared_read, sum(s.shared_blks_hit) as shared_hit,
       sum(s.temp_blks_read) as temp_read
     from normalized s join lateral (
       select r.label from rules r where s.shape ~ r.pattern and s.toplevel = (r.label = 'import_rpc')
       order by r.priority limit 1
     ) match on true group by match.label`,
    [Object.keys(statements), Object.values(statements)],
  );
  return { rows, epoch: JSON.stringify(info) };
}

/** يقيس قراءات الجداول والفهارس حتى عند غياب إضافة العبارات. */
async function relationSnapshot(db) {
  const { rows } = await db.query(
    `select relname as label, coalesce(heap_blks_read, 0) as heap_read, coalesce(heap_blks_hit, 0) as heap_hit,
      coalesce(idx_blks_read, 0) as index_read, coalesce(idx_blks_hit, 0) as index_hit
     from pg_statio_user_tables where schemaname = 'public' and relname = any($1::text[])`,
    [Object.keys(relations)],
  );
  return { rows };
}

const sources = [
  {
    name: "functions",
    labels: functions,
    read: functionSnapshot,
    fields: ["calls", "total_ms", "self_ms"],
  },
  {
    name: "statements",
    labels: statements,
    read: statementSnapshot,
    fields: ["calls", "total_ms", "shared_read", "shared_hit", "temp_read"],
  },
  {
    name: "relations",
    labels: relations,
    read: relationSnapshot,
    fields: ["heap_read", "heap_hit", "index_read", "index_hit"],
  },
];

/** يحصر مخرجات التشخيص في أسماء ثابتة وعدادات رقمية دون قبول أي نص من قاعدة البيانات. */
export function isProfileLine(line) {
  const [prefix, kind, origin, label, ...metrics] = line.split(" ");
  if (prefix !== "P3") return false;
  const source = sources.find(({ name }) => origin === `source=${name}`);
  if (!source) return false;
  if (kind === "SC-006-PROFILE-SOURCE") {
    return metrics.length === 0 && /^state=(ok|empty|unavailable|unstable|error)$/u.test(label);
  }
  if (kind !== "SC-006-PROFILE" || metrics.length !== source.fields.length) return false;
  const names =
    source.name === "statements" ? Object.keys(source.labels) : Object.values(source.labels);
  if (!names.some((name) => label === `key=${name}`)) return false;
  return source.fields.every((field, index) => {
    const start = `${field}=`;
    const pattern = field.endsWith("_ms") ? /^\d{1,12}\.\d{3}$/u : /^\d{1,16}$/u;
    return metrics[index].startsWith(start) && pattern.test(metrics[index].slice(start.length));
  });
}

/** يطرح اللقطتين على مستوى الفئة، ويرفض العدادات المتراجعة بدل إظهار تكلفة وهمية. */
function profileDelta(source, before, after) {
  if (!before || !after) return { state: "unavailable", lines: [] };
  if (before.epoch !== after.epoch) return { state: "unstable", lines: [] };
  const prior = new Map(before.rows.map((row) => [row.label, row]));
  const latest = new Map(after.rows.map((row) => [row.label, row]));
  const lines = [];
  for (const [label, name] of Object.entries(source.labels)) {
    const values = source.fields.map(
      (field) => Number(latest.get(label)?.[field] ?? 0) - Number(prior.get(label)?.[field] ?? 0),
    );
    if (
      values.some(
        (value, index) =>
          !Number.isFinite(value) ||
          value < 0 ||
          (!source.fields[index].endsWith("_ms") && !Number.isSafeInteger(value)),
      )
    ) {
      return { state: "unstable", lines: [] };
    }
    if (values.some((value) => value > 0)) {
      const metrics = source.fields.map(
        (field, index) =>
          `${field}=${field.endsWith("_ms") ? values[index].toFixed(3) : values[index]}`,
      );
      lines.push(
        `P3 SC-006-PROFILE source=${source.name} key=${source.name === "statements" ? label : name} ${metrics.join(" ")}`,
      );
    }
  }
  return { state: lines.length ? "ok" : "empty", lines };
}

/** يأخذ لقطة قبل الحجز ويردّ بقياس اختياري بعد انتهاء المحاولة، حتى إن أُلغي الاستيراد. */
export async function beginImportSqlProfile(db) {
  requireIsolated();
  const snapshots = [];
  for (const source of sources) {
    try {
      snapshots.push({ source, before: await source.read(db) });
    } catch {
      console.log(`P3 SC-006-PROFILE-SOURCE source=${source.name} state=error`);
    }
  }

  /** يمهل PostgreSQL لنشر العدادات ثم يطبع أرقامًا وفئات ثابتة فقط، دون التأثير في نتيجة القبول. */
  return async function finishImportSqlProfile() {
    await delay(1200);
    for (const { source, before } of snapshots) {
      try {
        const result = profileDelta(source, before, before ? await source.read(db) : null);
        console.log(`P3 SC-006-PROFILE-SOURCE source=${source.name} state=${result.state}`);
        for (const line of result.lines) console.log(line);
      } catch {
        console.log(`P3 SC-006-PROFILE-SOURCE source=${source.name} state=error`);
      }
    }
  };
}
