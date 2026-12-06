-- Sub-region first findings on high bills (one row per site and billing month), filled through the Excel format.
create table if not exists public.mg_high_bill_findings (
  site_id text not null,
  billing_month date not null,
  sub_region text,
  grid text,
  team_leader text,
  billed_kwh numeric,
  last_month_kwh numeric,
  criteria_kwh numeric,
  criteria_basis text,
  excess_kwh numeric,
  category text check (category in ('As per Actual','High Billing')),
  sub_category text check (sub_category in ('A1 CP theft by owner','A2 Network expansion','A3 Not identified yet','B1 Meter faulty','B2 Excessive units charged','B3 Other')),
  meter_fault_type text,
  remarks text,
  field_total_reading numeric,
  field_reading_date date,
  disco_billed_reading numeric,
  evidence_ref text,
  action_required text,
  action_owner text,
  target_date date,
  status text not null default 'Pending finding' check (status in ('Pending finding','Finding given','Field verification','Action taken','Closed')),
  closing_remarks text,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid(),
  primary key (site_id, billing_month)
);
alter table public.mg_high_bill_findings enable row level security;
drop policy if exists hbf_read on public.mg_high_bill_findings;
drop policy if exists hbf_insert on public.mg_high_bill_findings;
drop policy if exists hbf_update on public.mg_high_bill_findings;
create policy hbf_read on public.mg_high_bill_findings for select to authenticated using (public.meter_can_access_code(site_id));
create policy hbf_insert on public.mg_high_bill_findings for insert to authenticated with check (public.meter_can_access_code(site_id));
create policy hbf_update on public.mg_high_bill_findings for update to authenticated using (public.meter_can_access_code(site_id)) with check (public.meter_can_access_code(site_id));
grant select, insert, update on public.mg_high_bill_findings to authenticated;
create index if not exists hbf_region_month on public.mg_high_bill_findings(sub_region, billing_month);
