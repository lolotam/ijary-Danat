-- 355_company_purge_email_test_reservations.sql
--
-- يضيف جدول `email_test_reservations` إلى قائمة الجداول التي تُحذف صفوفها عند
-- الحذف النهائي للشركة، حتى لا يفشل حذف شركة أرسلت رسالة بريد تجريبية يوماً.
--
-- Why:
--   - `email_test_reservations` was created by migration 344 after migration
--     346 fixed the purge list, so `company_purge_tables()` never named it.
--   - Its `company_id` references `public.companies(id)` without a cascade, so
--     `platform_delete_empty_company` (migration 347) fails on the foreign key
--     at `delete from public.companies` for any company that ever sent a test
--     email.
--   - The reservations are company data used only for the hourly test-email
--     quota; nothing needs them once the company is gone, so they are purged,
--     not retained.
--
-- Rollback: re-run the `create or replace function public.company_purge_tables()`
-- definition (with its revoke/grant) from `346_company_archive_delete.sql`.

begin;

-- يعيد قائمة الجداول التي تُحذف صفوفها عند حذف الشركة؛ `platform_audit_log` محفوظ دائماً.
create or replace function public.company_purge_tables()
returns text[]
language sql
immutable
security invoker
set search_path = public
as $$
  select array[
    'audit_logs', 'backups', 'building_categories', 'buildings', 'card_visibility',
    'commercial_brand_contracts', 'commercial_brands', 'company_counters', 'company_domains',
    'company_limits', 'company_modules', 'company_secrets', 'company_storage_usage',
    'company_subscriptions', 'company_usage_monthly', 'concession_invoices', 'concessions',
    'contact_inquiries', 'contract_closeout_deductions', 'contract_closeout_invoice_actions',
    'contract_closeouts', 'contract_extra_charges', 'contract_operational_events',
    'contract_units', 'contracts', 'cron_jobs', 'custom_role_permissions', 'custom_roles',
    'deposits', 'electricity_charges', 'electricity_meters', 'electricity_tariffs',
    'email_signatures', 'email_test_reservations', 'email_webhook_events',
    'employee_documents', 'employees',
    'evolution_connections', 'expense_categories', 'expenses', 'failed_login_attempts',
    'gateway_connections', 'generated_reports', 'gmail_connections', 'gmail_messages',
    'impersonation_sessions', 'import_batches', 'insurance_payments', 'invoice_items',
    'invoice_years', 'invoices', 'job_requests', 'landing_carousel_slides', 'landing_media',
    'landing_page_sections', 'landing_page_settings', 'leasing_inquiries',
    'maintenance_requests', 'meter_readings', 'mfa_recovery_codes', 'notification_templates',
    'notifications', 'option_list_items', 'option_lists', 'partial_payments',
    'password_reset_tokens', 'payment_allocations', 'payment_requests', 'payments',
    'profiles', 'properties', 'provider_configs', 'receipts', 'refunds', 'report_schedules',
    'role_permissions', 'salaries', 'tenant_documents', 'tenant_messages', 'tenants', 'units',
    'user_custom_roles', 'user_notices', 'user_roles', 'user_tenants', 'webhook_events',
    'whatsapp_chats', 'whatsapp_connections', 'whatsapp_contact_contracts',
    'whatsapp_contacts', 'whatsapp_messages'
  ]::text[];
$$;

revoke execute on function public.company_purge_tables() from public, anon, authenticated;
grant execute on function public.company_purge_tables() to service_role;

commit;
