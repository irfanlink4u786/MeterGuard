-- High bills per sub-region on its latest bill month (welcome page tiles). Same rules as the Overview page:
-- criteria = HQ locked > HQ limit (meter_sites.monthly_limit) > RMS > average of >=2 of the 3 previous months; flagged above criteria + 10%.
create or replace function public.mg_high_bill_counts()
returns table(sub_region text, bill_month date, billed_sites int, high_bills int)
language sql stable security invoker set search_path = public as $$
  with b as (
    select sub_region, site_id, date_trunc('month', billing_month)::date m, billed_kwh::numeric kwh
    from mg_billing_by_site where billing_month >= '2025-01-01' and billed_kwh is not null and sub_region is not null
  ), cnt as (select sub_region, m, count(distinct site_id) n from b group by 1, 2),
  latest as (
    select c.sub_region, max(c.m) m from cnt c
    where c.n >= 0.5 * (select max(n) from cnt x where x.sub_region = c.sub_region) group by 1
  ), cur as (
    select distinct on (b.sub_region, b.site_id) b.sub_region, b.site_id, b.m, b.kwh
    from b join latest l on l.sub_region = b.sub_region and l.m = b.m order by b.sub_region, b.site_id
  ), crit as (
    select c.*, coalesce(
      (select nullif(locked_kwh, 0)::numeric from mg_master_hq_locked_criteria h where h.site_id::text = c.site_id and locked_kwh > 0 limit 1),
      (select monthly_limit::numeric from meter_sites s where s.site_code = c.site_id and monthly_limit > 0 limit 1),
      (select rms_kwh::numeric from mg_master_rms_consumption r where r.site_id::text = c.site_id and rms_kwh > 0 limit 1),
      (select case when count(*) >= 2 then avg(p.kwh) end from b p
        where p.sub_region = c.sub_region and p.site_id = c.site_id and p.kwh > 0
          and p.m in ((c.m - interval '1 month')::date, (c.m - interval '2 month')::date, (c.m - interval '3 month')::date))
    ) criteria from cur c
  )
  select sub_region, max(m), count(*)::int, count(*) filter (where criteria is not null and kwh > criteria * 1.10)::int
  from crit group by sub_region order by sub_region
$$;
grant execute on function public.mg_high_bill_counts() to authenticated;

-- Superseded on 2026-12-07 by the version in the database: adds HQ Final criteria (mg_master_hq_final_criteria) after the HQ limit and before RMS,
-- and returns hq_month / hq_high_billing (HQ's own 'High Billing Site' count) as a reference.
