-- DISCO account of each site: consumer ID and 14-digit reference number printed on the bill.
-- Bulk bill upload uses it to match every page of a merged bill PDF to its site. It is filled from
-- sub-region consumer lists and learned automatically whenever a bill is saved against a site.
create table if not exists public.meter_site_accounts (
  site_id uuid primary key references public.meter_sites(id) on delete cascade,
  disco text,
  consumer_id text,            -- digits only, e.g. 7498929
  reference_no text,           -- 14 digits, no spaces, e.g. 44115140306005
  ru text check (ru in ('U', 'R')),
  source text not null default 'bill',   -- 'bill' (learned from a saved bill) or 'list' (sub-region list)
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create index if not exists meter_site_accounts_consumer on public.meter_site_accounts (consumer_id) where consumer_id is not null;
create index if not exists meter_site_accounts_reference on public.meter_site_accounts (reference_no) where reference_no is not null;

alter table public.meter_site_accounts enable row level security;
drop policy if exists account_read on public.meter_site_accounts;
drop policy if exists account_insert on public.meter_site_accounts;
drop policy if exists account_update on public.meter_site_accounts;
create policy account_read on public.meter_site_accounts for select to authenticated using (public.meter_can_access(site_id));
create policy account_insert on public.meter_site_accounts for insert to authenticated with check (public.meter_can_access(site_id));
create policy account_update on public.meter_site_accounts for update to authenticated using (public.meter_can_access(site_id)) with check (public.meter_can_access(site_id));
grant select, insert, update on public.meter_site_accounts to authenticated;

-- Which bill page a cycle came from, for merged PDFs (one PDF, many bills).
alter table public.meter_billing_cycles add column if not exists bill_pdf_page integer;
