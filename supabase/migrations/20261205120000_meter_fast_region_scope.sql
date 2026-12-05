-- MeterGuard (live project jwgtnlfyaoxtadgtuxpi): fast, complete regional access.
-- 1. One lookup table maps every site code to a normalized region key, so 'C-1', 'C1' and 'Central-1' all become '1'.
--    Previously access only counted sites in meter_sites (1,014), hiding 873 site-master sites and their billing rows.
-- 2. The restrictive region guard is checked once per query (hashed sub-plan) instead of once per row (4-6 s per table).
-- Same people see the same regions; admins (meter_profiles.role = 'admin') still see everything. Write rights are unchanged.

create or replace function public.mg_region_key(r text) returns text
language sql immutable set search_path = '' as $$
  select case when k ~ '^c[0-9]' then substr(k, 2) else k end
  from (select replace(replace(replace(lower(trim(coalesce(r, ''))), 'central', ''), ' ', ''), '-', '') as k) x
$$;

create table if not exists public.meter_site_scope (
  site_code text primary key,
  site_uuid uuid,
  region_key text not null
);
create index if not exists meter_site_scope_region_idx on public.meter_site_scope (region_key, site_code);
create index if not exists meter_site_scope_uuid_idx on public.meter_site_scope (site_uuid);
alter table public.meter_site_scope enable row level security;
drop policy if exists scope_read on public.meter_site_scope;
create policy scope_read on public.meter_site_scope for select to authenticated using (true);
revoke insert, update, delete on public.meter_site_scope from anon, authenticated;

-- Backfill: monitored sites first (they also carry the uuid), then the site master, then billing sources.
insert into public.meter_site_scope (site_code, site_uuid, region_key)
select site_code, id, public.mg_region_key(sub_region) from public.meter_sites where public.mg_region_key(sub_region) <> ''
on conflict (site_code) do update set site_uuid = excluded.site_uuid, region_key = excluded.region_key;
insert into public.meter_site_scope (site_code, region_key)
select site_id, public.mg_region_key(sub_region) from public.mg_site_master where public.mg_region_key(sub_region) <> ''
on conflict (site_code) do nothing;
insert into public.meter_site_scope (site_code, region_key)
select distinct on (site_id) site_id, public.mg_region_key(sub_region) from public.cp_billing_history where public.mg_region_key(sub_region) <> '' order by site_id, billed_month desc
on conflict (site_code) do nothing;
insert into public.meter_site_scope (site_code, region_key)
select distinct on (site_id) site_id, public.mg_region_key(sub_region) from public.mg_hq_high_billing_2026 where public.mg_region_key(sub_region) <> '' order by site_id, bill_month desc
on conflict (site_code) do nothing;

-- Keep the lookup current when sites are added or re-regioned (statement-level, so bulk uploads stay fast).
create or replace function public.meter_scope_sync_sites() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.meter_site_scope (site_code, site_uuid, region_key)
  select site_code, id, public.mg_region_key(sub_region) from new_rows where public.mg_region_key(sub_region) <> ''
  on conflict (site_code) do update set site_uuid = excluded.site_uuid, region_key = excluded.region_key;
  return null;
end $$;
create or replace function public.meter_scope_sync_codes() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- tg_argv[0]: site column, tg_argv[1]: region column of the source table
  execute format('insert into public.meter_site_scope (site_code, region_key)
                  select distinct on (%1$I) %1$I, public.mg_region_key(%2$I) from new_rows where public.mg_region_key(%2$I) <> %3$L
                  on conflict (site_code) do update set region_key = excluded.region_key
                  where public.meter_site_scope.site_uuid is null', tg_argv[0], tg_argv[1], '');
  return null;
end $$;

drop trigger if exists meter_scope_sites_ins on public.meter_sites;
drop trigger if exists meter_scope_sites_upd on public.meter_sites;
create trigger meter_scope_sites_ins after insert on public.meter_sites referencing new table as new_rows for each statement execute function public.meter_scope_sync_sites();
create trigger meter_scope_sites_upd after update on public.meter_sites referencing new table as new_rows for each statement execute function public.meter_scope_sync_sites();
drop trigger if exists meter_scope_master_ins on public.mg_site_master;
drop trigger if exists meter_scope_master_upd on public.mg_site_master;
create trigger meter_scope_master_ins after insert on public.mg_site_master referencing new table as new_rows for each statement execute function public.meter_scope_sync_codes('site_id', 'sub_region');
create trigger meter_scope_master_upd after update on public.mg_site_master referencing new table as new_rows for each statement execute function public.meter_scope_sync_codes('site_id', 'sub_region');
drop trigger if exists meter_scope_cp_ins on public.cp_billing_history;
create trigger meter_scope_cp_ins after insert on public.cp_billing_history referencing new table as new_rows for each statement execute function public.meter_scope_sync_codes('site_id', 'sub_region');
drop trigger if exists meter_scope_high_ins on public.mg_hq_high_billing_2026;
create trigger meter_scope_high_ins after insert on public.mg_hq_high_billing_2026 referencing new table as new_rows for each statement execute function public.meter_scope_sync_codes('site_id', 'sub_region');

-- Who may see what (evaluated once per query).
create or replace function public.meter_all_regions() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.meter_profiles where user_id = (select auth.uid()) and active and role = 'admin')
$$;
create or replace function public.meter_my_region_keys() returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct public.mg_region_key(r.sub_region)), '{}')
  from public.meter_rm_regions r join public.meter_profiles p on p.user_id = r.user_id and p.active
  where r.user_id = (select auth.uid())
$$;
create or replace function public.meter_my_assigned_codes() returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(s.site_code), '{}')
  from public.meter_site_assignments a join public.meter_sites s on s.id = a.site_id
  join public.meter_profiles p on p.user_id = a.user_id and p.active
  where a.user_id = (select auth.uid())
$$;

-- Same signatures as before, so existing policies and the app keep working; now index lookups.
create or replace function public.meter_can_access(p_site uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.meter_all_regions()
      or exists (select 1 from public.meter_site_scope s where s.site_uuid = p_site and s.region_key = any (public.meter_my_region_keys()))
      or exists (select 1 from public.meter_site_assignments a join public.meter_profiles p on p.user_id = a.user_id and p.active
                 where a.user_id = (select auth.uid()) and a.site_id = p_site)
$$;
create or replace function public.meter_can_access_code(code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.meter_all_regions()
      or exists (select 1 from public.meter_site_scope s where s.site_code = code and s.region_key = any (public.meter_my_region_keys()))
      or code = any (public.meter_my_assigned_codes())
$$;

revoke all on function public.meter_all_regions(), public.meter_my_region_keys(), public.meter_my_assigned_codes() from public, anon;
grant execute on function public.meter_all_regions(), public.meter_my_region_keys(), public.meter_my_assigned_codes() to authenticated;

-- Replace the per-row restrictive guard with the set-based form on every code-keyed table.
do $$
declare t record;
begin
  for t in select * from (values
    ('cp_billing_history', 'site_id'), ('meter_rms_criteria', 'site_code'), ('mg_c6_billing', 'site_id'),
    ('mg_case_action_register', 'site_id'), ('mg_field_visits', 'site_id'), ('mg_hq_billing_history', 'site_id'),
    ('mg_hq_high_billing_2026', 'site_id'), ('mg_investigation_cases', 'site_id'), ('mg_master_billing_consumption', 'site_id'),
    ('mg_master_hq_locked_criteria', 'site_id'), ('mg_master_rms_consumption', 'site_id'), ('mg_meter_replacements', 'site_id'),
    ('mg_site_master', 'site_id')) v(tbl, col)
  loop
    execute format('drop policy if exists meter_region_guard on public.%I', t.tbl);
    execute format($p$create policy meter_region_guard on public.%1$I as restrictive for all to authenticated
      using ((select public.meter_all_regions())
             or %2$I in (select s.site_code from public.meter_site_scope s where s.region_key = any ((select public.meter_my_region_keys())::text[]))
             or %2$I = any ((select public.meter_my_assigned_codes())::text[]))
      with check ((select public.meter_all_regions())
             or %2$I in (select s.site_code from public.meter_site_scope s where s.region_key = any ((select public.meter_my_region_keys())::text[]))
             or %2$I = any ((select public.meter_my_assigned_codes())::text[]))$p$, t.tbl, t.col);
  end loop;
end $$;

-- Duplicate read policy on monthly billing (two identical "true" policies).
drop policy if exists mg_billing_read_authenticated on public.mg_master_billing_consumption;

-- Abs history: same set-based check.
drop policy if exists "view authorized abs history" on public.meter_abs_history;
create policy "view authorized abs history" on public.meter_abs_history for select to authenticated
  using ((select public.meter_all_regions())
         or site_code in (select s.site_code from public.meter_site_scope s where s.region_key = any ((select public.meter_my_region_keys())::text[])));

-- Monitored sites, readings and billing cycles: same set-based check (was one function call per row).
drop policy if exists "read assigned sites" on public.meter_sites;
create policy "read assigned sites" on public.meter_sites for select to authenticated
  using ((select public.meter_all_regions())
         or id in (select s.site_uuid from public.meter_site_scope s where s.region_key = any ((select public.meter_my_region_keys())::text[]))
         or site_code = any ((select public.meter_my_assigned_codes())::text[]));
drop policy if exists "read assigned meter records" on public.meter_readings;
create policy "read assigned meter records" on public.meter_readings for select to authenticated
  using ((select public.meter_all_regions())
         or site_id in (select s.site_uuid from public.meter_site_scope s
                        where s.region_key = any ((select public.meter_my_region_keys())::text[]) or s.site_code = any ((select public.meter_my_assigned_codes())::text[])));
drop policy if exists cycle_read on public.meter_billing_cycles;
create policy cycle_read on public.meter_billing_cycles for select to authenticated
  using ((select public.meter_all_regions())
         or site_id in (select s.site_uuid from public.meter_site_scope s
                        where s.region_key = any ((select public.meter_my_region_keys())::text[]) or s.site_code = any ((select public.meter_my_assigned_codes())::text[])));
