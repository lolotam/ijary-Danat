import { randomBytes, randomUUID } from "node:crypto";
import { contractRowsDigest, importCount } from "./worker-import-request.mjs";
import { companyOrigin, fakeOrigin, localApi, requireIsolated } from "./worker-safety.mjs";

export { importCount } from "./worker-import-request.mjs";
export const sampleCount = 20;
export const contractCount = 500;

/** ينشئ شركة مستقلة وحساب موظف اصطناعيًا عبر واجهة GoTrue المحلية. */
async function createCompany(db, slug) {
  requireIsolated();
  const origin = companyOrigin(slug);
  const companyId = randomUUID();
  const userId = randomUUID();
  const username = "phaseworker";
  const password = `p3-Worker!${randomBytes(18).toString("hex")}`;
  await db.query(
    `insert into public.companies (id, slug, name_ar, name_en, status)
    values ($1, $2, $2, $2, 'active')`,
    [companyId, slug],
  );
  await db.query(
    `insert into public.company_domains
    (company_id, host, kind, is_primary, verification_status)
    values ($1, $2, 'subdomain', true, 'verified')`,
    [companyId, new URL(origin).hostname],
  );
  await db.query("select public.seed_company_defaults($1)", [companyId]);

  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await fetch(`${localApi}/auth/v1/admin/users`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      id: userId,
      email: `${userId}@auth.ijary.invalid`,
      password,
      email_confirm: true,
      user_metadata: { company_id: companyId, username, display_name: "Phase 3 Staff" },
    }),
  });
  if (!response.ok || (await response.json()).id !== userId) throw new Error("CREATE_STAFF");
  const role = await db.query(
    `insert into public.user_roles (company_id, user_id, role)
    select company_id, id, 'admin' from public.profiles where company_id = $1 and id = $2`,
    [companyId, userId],
  );
  if (role.rowCount !== 1) throw new Error("CREATE_STAFF_ROLE");
  return { companyId, userId, username, password, slug, origin };
}

/** ينشئ عقارًا ووحدات فعلية بمفاتيح منفصلة لكل شركة. */
async function createUnits(db, company, suffix, count) {
  const {
    rows: [property],
  } = await db.query(
    `insert into public.properties (company_id, code, name_ar, name_en)
    values ($1, $2, 'عقار اختباري', 'Phase 3 Property') returning id`,
    [company.companyId, `${company.slug}-${suffix}`],
  );
  const { rows } = await db.query(
    `insert into public.units (company_id, property_id, code, name)
    select $1, $2, $3 || i, 'Unit ' || i from generate_series(1, $4::integer) as i
    returning id, code`,
    [company.companyId, property.id, `${company.slug}-${suffix}-`, count],
  );
  return rows;
}

/** ينشئ فواتير مدفوعة؛ زر الإرسال في جدول الفواتير لا يظهر للفواتير المستحقة. */
async function createSendInvoices(db, company, year) {
  const units = await createUnits(db, company, "send", sampleCount + 1);
  const inputs = units.map(({ id }, index) => ({
    unit_id: id,
    code: `${company.slug}-send-${String(index).padStart(3, "0")}`,
    email: `${company.slug}-send-${index}@example.invalid`,
    number: `1202555${String(100 + index).padStart(4, "0")}`,
  }));
  const data = JSON.stringify(inputs);
  await db.query(
    `insert into public.tenants (company_id, code, name, email, whatsapp, preferred_language)
    select $1, code, code, email, '+' || number, 'en'
    from jsonb_to_recordset($2::jsonb) as d(code text, email text, number text)`,
    [company.companyId, data],
  );
  await db.query(
    `insert into public.contracts (company_id, tenant_id, code, state, start_date, end_date, duration_months)
    select $1, t.id, t.code, 'active', make_date($3, 1, 1), make_date($3, 12, 31), 12
    from public.tenants t join jsonb_to_recordset($2::jsonb) as d(code text) using (code)
    where t.company_id = $1`,
    [company.companyId, data, year],
  );
  await db.query(
    `insert into public.contract_units (company_id, contract_id, unit_id, monthly_amount)
    select $1, a.id, d.unit_id, 125 from public.contracts a
    join jsonb_to_recordset($2::jsonb) as d(code text, unit_id uuid) using (code)
    where a.company_id = $1`,
    [company.companyId, data],
  );
  const { rows } = await db.query(
    `insert into public.invoices
    (company_id, contract_id, tenant_id, unit_id, code, idempotency_key, period_year, period_month,
      issue_date, due_date, subtotal, total, paid, state)
    select $1, a.id, a.tenant_id, d.unit_id, a.code, a.code, $3, 1,
      make_date($3, 1, 1), make_date($3, 1, 1), 125, 125, 125, 'paid' from public.contracts a
    join jsonb_to_recordset($2::jsonb) as d(code text, unit_id uuid) using (code)
    where a.company_id = $1 returning id, code`,
    [company.companyId, data, year],
  );
  if (rows.length !== sampleCount + 1) throw new Error("CREATE_SEND_INVOICES");
  const ids = new Map(rows.map(({ code, id }) => [code, id]));
  return inputs.map(({ code, email, number }) => ({ id: ids.get(code), code, email, number }));
}

/** يهيئ القناتين للشركة الاصطناعية؛ قالب الفاتورة الافتراضي يسمح بالبريد فقط. */
async function configureInvoiceDelivery(db, company) {
  const template = await db.query(
    `update public.notification_templates set channel = 'both'
      where company_id = $1 and code = 'invoice-document'`,
    [company.companyId],
  );
  if (template.rowCount !== 1) throw new Error("INVOICE_TEMPLATE_CHANNELS");
  const { rowCount } = await db.query(
    `update public.provider_configs
    set is_enabled = true, config = jsonb_set(config, '{api_base}', to_jsonb($2::text))
    where company_id = $1 and provider = 'evolution_api'`,
    [company.companyId, fakeOrigin],
  );
  if (rowCount !== 1) throw new Error("EVOLUTION_CONFIG");
  await db.query(
    `insert into public.whatsapp_connections (company_id, method, is_active, status, instance_name,
    connected_number, connected_at) values ($1, 'evolution_qr', true, 'connected', $2, '12025550199', now())`,
    [company.companyId, company.slug],
  );
}

/** يهيئ 500 عقد فعلي بلا فواتير للسنة الماضية كاملة في الشركة الثانية. */
async function createAnnualContracts(db, company, year) {
  const units = await createUnits(db, company, "annual", contractCount);
  const {
    rows: [renter],
  } = await db.query(
    `insert into public.tenants (company_id, code, name)
    values ($1, $2, 'Phase 3 Annual Renter') returning id`,
    [company.companyId, `${company.slug}-annual`],
  );
  const data = JSON.stringify(units);
  await db.query(
    `insert into public.contracts (company_id, tenant_id, code, state, start_date, end_date, duration_months)
    select $1, $3, code, 'active', make_date($4, 1, 1), make_date($4, 12, 31), 12
    from jsonb_to_recordset($2::jsonb) as d(code text)`,
    [company.companyId, data, renter.id, year],
  );
  const { rowCount } = await db.query(
    `insert into public.contract_units (company_id, contract_id, unit_id, monthly_amount)
    select $1, a.id, d.id, 125 from public.contracts a
    join jsonb_to_recordset($2::jsonb) as d(id uuid, code text) using (code)
    where a.company_id = $1`,
    [company.companyId, data],
  );
  if (rowCount !== contractCount) throw new Error("CREATE_ANNUAL_CONTRACTS");
}

/** يهيئ دفعة واحدة موزعة بالتساوي على 500 مستأجر، دون المرور بحد CSV. */
async function stageImport(db, company, year) {
  const renterCount = 500;
  const contractsPerRenter = 20;
  const units = await createUnits(db, company, "load", 100);
  const renterPrefix = `${company.slug}-load-renter-`;
  const prefix = `${company.slug}-import-`;
  const { rows: renters } = await db.query(
    `insert into public.tenants (company_id, code, name)
    select $1, $2 || i, 'Phase 3 Import Renter ' || i
    from generate_series(1, $3::integer) as i returning id, code`,
    [company.companyId, renterPrefix, renterCount],
  );
  const renterIds = new Map(renters.map(({ code, id }) => [code, id]));
  if (renterIds.size !== renterCount || new Set(renterIds.values()).size !== renterCount)
    throw new Error("STAGE_IMPORT");
  const {
    rows: [batch],
  } = await db.query(
    `insert into public.import_batches (company_id, entity, rows, requested_by)
    select $1, 'contracts', jsonb_agg(jsonb_build_object('code', $2 || i,
      'tenant_code', $3::text || (1 + (i - 1) / $8::integer),
      'unit_code', ($4::text[])[1 + (i % cardinality($4::text[]))], 'type', 'lease', 'state', 'expired',
      'start_date', make_date($5, 1, 1), 'end_date', make_date($5, 12, 31),
      'duration_months', 12, 'monthly_amount', 125)), $6
    from generate_series(1, $7::integer) as i returning id, rows`,
    [
      company.companyId,
      prefix,
      renterPrefix,
      units.map(({ code }) => code),
      year,
      company.userId,
      importCount,
      contractsPerRenter,
    ],
  );
  const unitIds = new Map(units.map(({ code, id }) => [code, id]));
  const contractsByRenter = new Map();
  const resolved = batch.rows.map(({ tenant_code, unit_code, ...row }) => {
    const tenantId = renterIds.get(tenant_code);
    const unitId = unitIds.get(unit_code);
    if (!tenantId || !unitId) throw new Error("STAGE_IMPORT");
    contractsByRenter.set(tenantId, (contractsByRenter.get(tenantId) ?? 0) + 1);
    return { ...row, tenant_id: tenantId, unit_id: unitId };
  });
  if (
    contractsByRenter.size !== renterCount ||
    [...contractsByRenter.values()].some((count) => count !== contractsPerRenter)
  )
    throw new Error("STAGE_IMPORT");
  const rowsDigest = contractRowsDigest(resolved, prefix);
  if (!rowsDigest) throw new Error("STAGE_IMPORT");
  return {
    id: batch.id,
    prefix,
    requestScope: {
      prefix,
      requestedBy: company.userId,
      rowsDigest,
      token: randomBytes(32).toString("hex"),
    },
  };
}

/** يجهّز المدخلات المحصورة بشركتي هذا التشغيل دون قراءة بيانات دخول اختبار المصادقة. */
export async function provisionFixtures(db) {
  requireIsolated();
  const suffix = randomBytes(6).toString("hex");
  const alpha = await createCompany(db, `p3worker-${suffix}-a`);
  const beta = await createCompany(db, `p3worker-${suffix}-b`);
  const {
    rows: [{ year }],
  } = await db.query("select extract(year from current_date)::integer as year");
  await configureInvoiceDelivery(db, alpha);
  const [recovery, ...samples] = await createSendInvoices(db, alpha, year);
  await createAnnualContracts(db, beta, year - 1);
  const batch = await stageImport(db, alpha, year - 2);
  const fairnessEmail = `${beta.slug}-fairness@example.invalid`;
  const {
    rows: [fairnessNotice],
  } = await db.query(
    `insert into public.notifications
    (company_id, type, channel, locale, subject, body, recipient_address, payload)
    values ($1, 'document_send', 'email', 'en', 'Phase 3 fairness', 'Synthetic delivery', $2,
      jsonb_build_object('recipient', $2::text)) returning id`,
    [beta.companyId, fairnessEmail],
  );
  return { alpha, beta, year, recovery, samples, batch, fairnessEmail, fairnessNotice };
}

/** يستدعي enqueue_job بصلاحية العامل الفعلية وضمن الشركة صاحبة المهمة. */
export async function enqueueForCompany(db, company, kind, payload, dedupeKey) {
  requireIsolated();
  await db.query("begin");
  try {
    await db.query("set local role company_service");
    await db.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({
        role: "company_service",
        company_id: company.companyId,
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
    ]);
    const {
      rows: [row],
    } = await db.query(
      `select public.enqueue_job($1, $2::jsonb, $3, $4) as id,
      clock_timestamp() as triggered_at`,
      [kind, JSON.stringify(payload), dedupeKey, company.userId],
    );
    await db.query("commit");
    return row;
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}
