-- 339_module_gate_policies.sql
--
-- يضيف سياسة تقييدية `module_gate` لكل جدول يملكه قسم اختياري، فيُرفض أي طلب
-- بيانات مباشر على الجدول حين يكون قسمه مقفلاً للشركة، لكل الأدوار المسجّلة.
--
-- Found in the quickstart Phase 2 step 7 local check (2026-11-28, SC-007): with
-- electricity switched off for a company, its admin could still read
-- `electricity_meters` straight through PostgREST. Migration 320 gates sections
-- inside `has_permission`, but RLS policies OR together and many of them check
-- `is_staff()` or `has_role(..., 'admin')` instead, so one ungated permissive
-- policy was enough to bypass the section switch.
--
-- A RESTRICTIVE policy is ANDed with every permissive policy, so it closes the
-- gap without rewriting each table's existing policies. Only `authenticated`
-- (staff and renters) is gated: `company_service` server paths and jobs check
-- the section themselves (`MODULE_DISABLED`, job `skipped`), and payment
-- settlement must keep working while a section is off (contracts/jobs.md).
-- Each gate also names `current_company_id()` because every non-service policy
-- must (src/db/isolation/tablesScoped.sqltest.ts); under AND it changes nothing.
--
-- Scope: tables owned by one optional section. The six core sections
-- (invoices, tenants, properties, units, contracts, payments) share their
-- tables across the whole panel and the renter portal, so they are not gated
-- here; `audit_logs` is gated for reads only, since every section writes to it.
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
      ('electricity_meters',         'electricity',     'all'),
      ('electricity_tariffs',        'electricity',     'all'),
      ('electricity_charges',        'electricity',     'all'),
      ('meter_readings',             'electricity',     'all'),
      ('deposits',                   'deposits',        'all'),
      ('expenses',                   'expenses',        'all'),
      ('expense_categories',         'expenses',        'all'),
      ('maintenance_requests',       'maintenance',     'all'),
      ('employees',                  'employees',       'all'),
      ('employee_documents',         'employees',       'all'),
      ('salaries',                   'employees',       'all'),
      ('gmail_connections',          'inbox',           'all'),
      ('gmail_messages',             'inbox',           'all'),
      ('generated_reports',          'reports',         'all'),
      ('report_schedules',           'reports',         'all'),
      ('audit_logs',                 'audit',           'select'),
      ('gateway_connections',        'online_payments', 'all'),
      ('payment_requests',           'online_payments', 'all'),
      ('evolution_connections',      'whatsapp',        'all'),
      ('whatsapp_connections',       'whatsapp',        'all'),
      ('whatsapp_chats',             'whatsapp',        'all'),
      ('whatsapp_contacts',          'whatsapp',        'all'),
      ('whatsapp_contact_contracts', 'whatsapp',        'all'),
      ('whatsapp_messages',          'whatsapp',        'all'),
      ('landing_page_settings',      'landing_page',    'all'),
      ('landing_page_sections',      'landing_page',    'all'),
      ('landing_carousel_slides',    'landing_page',    'all'),
      ('landing_media',              'landing_page',    'all'),
      ('leasing_inquiries',          'landing_page',    'all'),
      ('contact_inquiries',          'landing_page',    'all')
    ) as t(table_name, module_key, command)
  loop
    execute format('drop policy if exists module_gate on public.%I', gate.table_name);
    if gate.command = 'select' then
      execute format(
        'create policy module_gate on public.%I as restrictive for select to authenticated
           using (company_id = (select public.current_company_id())
                  and (select public.module_enabled(%L)))',
        gate.table_name, gate.module_key
      );
    else
      execute format(
        'create policy module_gate on public.%I as restrictive for all to authenticated
           using (company_id = (select public.current_company_id())
                  and (select public.module_enabled(%L)))
           with check (company_id = (select public.current_company_id())
                       and (select public.module_enabled(%L)))',
        gate.table_name, gate.module_key, gate.module_key
      );
    end if;
  end loop;
end;
$$;
