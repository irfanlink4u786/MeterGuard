-- Final HQ Criteria master: HQ "Site Wise Working" sheet, one row per site (latest month loaded wins).
-- Loaded 2026-12-07 from Detailed_Site_List.xlsx, sheet "Site Wise Working Sep-2026", Central region (4,319 sites).
create table if not exists public.mg_master_hq_final_criteria (
  site_id text primary key,
  region text, sub_region text, bill_payment_mode text, site_type text, site_technology text, grid text,
  sharing_status text, disco text, site_status text,
  month date not null,
  billed_kwh numeric, bill_amount numeric,
  final_criteria_kwh numeric,
  excessive_kwh numeric, variance_pct numeric, unit_category text, site_category text,
  source text, updated_at timestamptz not null default now()
);
create index if not exists mg_hq_final_criteria_sub on public.mg_master_hq_final_criteria(sub_region);
alter table public.mg_master_hq_final_criteria enable row level security;
drop policy if exists hq_final_criteria_read on public.mg_master_hq_final_criteria;
create policy hq_final_criteria_read on public.mg_master_hq_final_criteria for select to authenticated using (true);
grant select on public.mg_master_hq_final_criteria to authenticated;
