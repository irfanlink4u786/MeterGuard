CREATE OR REPLACE FUNCTION public.mg_high_bill_counts()
RETURNS TABLE(sub_region text, bill_month date, billed_sites integer, high_bills integer, hq_month date, hq_high_billing integer, band_8_10k integer, band_10k_plus integer)
LANGUAGE sql STABLE SET search_path TO 'public' AS $function$
with cnt as materialized (
 select sub_region, date_trunc('month', billing_month)::date m, count(distinct site_id)::int n,
 count(distinct site_id) filter (where billed_kwh >= 8000 and billed_kwh < 10000)::int b8,
 count(distinct site_id) filter (where billed_kwh >= 10000)::int b10
 from mg_billing_by_site where billing_month >= '2025-01-01' and billed_kwh is not null and sub_region like 'Central-%' group by 1,2
), maxima as (select sub_region,max(n) top_n from cnt group by 1),
latest as (select c.sub_region,max(c.m) m from cnt c join maxima x using(sub_region) where c.n>=0.5*x.top_n group by 1),
highs as (select h.sub_region,h.bill_month,count(*)::int high from mg_master_high_bills h join latest l on l.sub_region=h.sub_region and l.m=h.bill_month group by 1,2),
ours as (select c.sub_region,c.m,c.n,coalesce(h.high,0) high,c.b8,c.b10 from cnt c join latest l on l.sub_region=c.sub_region and l.m=c.m left join highs h on h.sub_region=c.sub_region and h.bill_month=c.m),
hq as (select sub_region,max(month) m,count(*) filter(where site_category='High Billing Site')::int high from mg_master_hq_final_criteria where sub_region like 'Central-%' group by 1)
select coalesce(o.sub_region,h.sub_region) as sub_region,o.m as bill_month,o.n as billed_sites,o.high as high_bills,h.m as hq_month,h.high as hq_high_billing,o.b8 as band_8_10k,o.b10 as band_10k_plus from ours o full join hq h on h.sub_region=o.sub_region order by 1
$function$;