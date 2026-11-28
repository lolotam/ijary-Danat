-- 340_module_gate_core_sections.sql
--
-- يمدّ سياسة القفل `module_gate` من migration 339 إلى جداول الأقسام الأساسية الستة
-- (الفواتير، المستأجرون، العقارات، الوحدات، العقود، المدفوعات)، فيُرفض طلب البيانات
-- المباشر على جداول أي قسم مقفل منها أيضاً.
--
-- Owner decision (2026-11-28): SC-007 requires every direct request to a
-- switched-off section to be refused, core sections included. These tables are
-- shared across the panel and the renter portal, so switching a core section
-- off also hides its rows inside other sections' pages (embedded relations come
-- back empty). That is the accepted consequence of turning the section off.
--
-- Left ungated on purpose:
--   - `user_tenants` links a renter's sign-in to their renter record and is read
--     by other tables' policies; gating it would act as a second account switch.
--   - `commercial_brands` and `commercial_brand_contracts` belong to both the
--     landing page and contracts, so no single section owns them.
--
-- Same shape as migration 339: restrictive, `authenticated` only, names
-- `current_company_id()`. Payment settlement runs as `company_service` and is
-- not affected.
--
-- Rollback: drop policy module_gate on each table listed below.
--
-- Guarded by src/db/modules/moduleGate.sqltest.ts.

do $$
declare
  gate record;
begin
  for gate in
    select * from (values
      ('invoices',                          'invoices'),
      ('invoice_items',                     'invoices'),
      ('invoice_years',                     'invoices'),
      ('concessions',                       'invoices'),
      ('concession_invoices',               'invoices'),
      ('tenants',                           'tenants'),
      ('tenant_documents',                  'tenants'),
      ('tenant_messages',                   'tenants'),
      ('properties',                        'properties'),
      ('buildings',                         'properties'),
      ('building_categories',               'properties'),
      ('units',                             'units'),
      ('contracts',                         'contracts'),
      ('contract_units',                    'contracts'),
      ('contract_extra_charges',            'contracts'),
      ('contract_closeouts',                'contracts'),
      ('contract_closeout_deductions',      'contracts'),
      ('contract_closeout_invoice_actions', 'contracts'),
      ('contract_operational_events',       'contracts'),
      ('insurance_payments',                'contracts'),
      ('payments',                          'payments'),
      ('payment_allocations',               'payments'),
      ('partial_payments',                  'payments'),
      ('refunds',                           'payments'),
      ('receipts',                          'payments')
    ) as t(table_name, module_key)
  loop
    execute format('drop policy if exists module_gate on public.%I', gate.table_name);
    execute format(
      'create policy module_gate on public.%I as restrictive for all to authenticated
         using (company_id = (select public.current_company_id())
                and (select public.module_enabled(%L)))
         with check (company_id = (select public.current_company_id())
                     and (select public.module_enabled(%L)))',
      gate.table_name, gate.module_key, gate.module_key
    );
  end loop;
end;
$$;
