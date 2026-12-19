-- CAPTCHA Desk: several operators can fetch bills at the same time without fetching the same site twice.
-- A site is claimed by one operator (a random id per browser tab, because field staff share one login) for
-- 10 minutes; the claim is released when the bill is saved, skipped or fails. An expired claim can be taken over.
create table if not exists public.mg_fetch_claims (
  site_id uuid primary key references public.meter_sites(id) on delete cascade,
  billing_month date not null,
  operator text not null,
  operator_name text,
  claimed_at timestamptz not null default now(),
  claimed_by uuid default auth.uid()
);
alter table public.mg_fetch_claims enable row level security;
drop policy if exists fetch_claims_read on public.mg_fetch_claims;
drop policy if exists fetch_claims_insert on public.mg_fetch_claims;
drop policy if exists fetch_claims_update on public.mg_fetch_claims;
drop policy if exists fetch_claims_delete on public.mg_fetch_claims;
create policy fetch_claims_read on public.mg_fetch_claims for select to authenticated using (public.meter_can_access(site_id));
create policy fetch_claims_insert on public.mg_fetch_claims for insert to authenticated with check (public.meter_can_access(site_id));
create policy fetch_claims_update on public.mg_fetch_claims for update to authenticated using (public.meter_can_access(site_id)) with check (public.meter_can_access(site_id));
create policy fetch_claims_delete on public.mg_fetch_claims for delete to authenticated using (public.meter_can_access(site_id));
grant select, insert, update, delete on public.mg_fetch_claims to authenticated;

-- Claims the site for this operator; false when another operator holds a live claim. Runs with the caller's rights (RLS applies).
create or replace function public.mg_claim_fetch(p_site uuid, p_month date, p_operator text, p_name text default null)
returns boolean language plpgsql security invoker set search_path = public as $$
declare ok boolean;
begin
  insert into mg_fetch_claims as c (site_id, billing_month, operator, operator_name, claimed_at)
  values (p_site, p_month, p_operator, p_name, now())
  on conflict (site_id) do update set billing_month = excluded.billing_month, operator = excluded.operator,
    operator_name = excluded.operator_name, claimed_at = now(), claimed_by = auth.uid()
  where c.operator = excluded.operator or c.claimed_at < now() - interval '10 minutes'
  returning true into ok;
  return coalesce(ok, false);
end $$;

create or replace function public.mg_release_fetch(p_site uuid, p_operator text)
returns void language sql security invoker set search_path = public as $$
  delete from mg_fetch_claims where site_id = p_site and operator = p_operator
$$;

revoke all on function public.mg_claim_fetch(uuid, date, text, text), public.mg_release_fetch(uuid, text) from public, anon;
grant execute on function public.mg_claim_fetch(uuid, date, text, text), public.mg_release_fetch(uuid, text) to authenticated;
