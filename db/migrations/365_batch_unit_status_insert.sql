begin;

/**
 * يزامن حالات الوحدات بعد اكتمال إدراج روابط العقود، حتى لا تتكرر المزامنة للوحدة نفسها ضمن العبارة.
 * تتولى الدالة المشتركة فرض سياق المستدعي وترتيب أقفال الوحدات.
 */
create function public.tg_contract_units_sync_unit_status_insert()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  _company uuid := public.current_company_id();
  _units uuid[];
begin
  select array_agg(distinct cu.unit_id) into _units
    from inserted_contract_units cu
   where _company is null or cu.company_id = _company;

  if _units is not null then
    perform public.sync_unit_status_many(_units);
  end if;
  return null;
end;
$$;

revoke execute on function public.tg_contract_units_sync_unit_status_insert()
  from public, anon, authenticated, company_service, service_role;

drop trigger trg_contract_units_sync_unit_status on public.contract_units;
create trigger trg_contract_units_sync_unit_status
  after delete or update of unit_id on public.contract_units
  for each row execute function public.tg_contract_units_sync_unit_status();

create trigger trg_contract_units_sync_unit_status_insert
  after insert on public.contract_units
  referencing new table as inserted_contract_units
  for each statement execute function public.tg_contract_units_sync_unit_status_insert();

commit;
