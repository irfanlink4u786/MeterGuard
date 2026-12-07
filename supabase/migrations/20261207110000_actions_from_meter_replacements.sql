-- 2026-12-07: meter replacement register (Detailed Billing Analysis, now removed) copied into the Action Tracker.
insert into mg_action_taken (site_id, sub_region, action_type, action_date, details, reference, uploaded_by)
select r.site_id, r.sub_region, 'CP meter replaced (faulty)', r.replaced_at::date, coalesce(nullif(r.note, ''), 'CP meter replaced'), r.source_file, 'Meter replacement register (Detailed Billing Analysis)'
from mg_meter_replacements r where r.status = 'replaced' and r.replaced_at is not null
on conflict (site_id, action_type, action_date) do nothing;
