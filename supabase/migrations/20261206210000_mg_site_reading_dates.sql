-- Reading date master: each site's latest DISCO meter-reading date, its reading day of the month and the next
-- expected reading date. Kept up to date by the database whenever a bill is saved (web fetch, bulk upload, ABS).
create table if not exists public.mg_site_reading_dates (
  site_id uuid primary key references public.meter_sites(id) on delete cascade,
  site_code text,
  last_bill_month date,
  last_reading_date date,
  issue_date date,
  reading_day int,
  next_reading_date date,
  bills_on_file int not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.mg_site_reading_dates enable row level security;
drop policy if exists reading_dates_read on public.mg_site_reading_dates;
create policy reading_dates_read on public.mg_site_reading_dates for select to authenticated using (public.meter_can_access(site_id));
grant select on public.mg_site_reading_dates to authenticated;

create or replace function public.mg_refresh_reading_date(p_site uuid) returns void
language plpgsql security definer set search_path = public as $$
declare c record; n int; d date;
begin
  select billing_month, (reading_date at time zone 'Asia/Karachi')::date rd, issuance_date
    into c from meter_billing_cycles where site_id = p_site and reading_date is not null
    order by reading_date desc, billing_month desc limit 1;
  select count(*) into n from meter_billing_cycles where site_id = p_site;
  if c.rd is null then delete from mg_site_reading_dates where site_id = p_site; return; end if;
  -- Same day next month, clamped to the month's last day (31 Jan -> 28/29 Feb).
  d := least(date_trunc('month', c.rd + interval '1 month')::date + (extract(day from c.rd)::int - 1),
             (date_trunc('month', c.rd + interval '1 month') + interval '1 month - 1 day')::date);
  insert into mg_site_reading_dates as m (site_id, site_code, last_bill_month, last_reading_date, issue_date, reading_day, next_reading_date, bills_on_file, updated_at)
  select p_site, s.site_code, c.billing_month, c.rd, c.issuance_date, extract(day from c.rd)::int, d, n, now() from meter_sites s where s.id = p_site
  on conflict (site_id) do update set site_code = excluded.site_code, last_bill_month = excluded.last_bill_month, last_reading_date = excluded.last_reading_date,
    issue_date = excluded.issue_date, reading_day = excluded.reading_day, next_reading_date = excluded.next_reading_date, bills_on_file = excluded.bills_on_file, updated_at = now();
end $$;

create or replace function public.mg_cycles_reading_date_trg() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then perform mg_refresh_reading_date(old.site_id); end if;
  if tg_op in ('INSERT', 'UPDATE') and (tg_op = 'INSERT' or new.site_id is distinct from old.site_id) then perform mg_refresh_reading_date(new.site_id); end if;
  return null;
end $$;
drop trigger if exists mg_cycles_reading_date on public.meter_billing_cycles;
create trigger mg_cycles_reading_date after insert or update or delete on public.meter_billing_cycles
  for each row execute function public.mg_cycles_reading_date_trg();

-- Fill from every bill already saved.
select public.mg_refresh_reading_date(site_id) from (select distinct site_id from public.meter_billing_cycles) x;
