-- Security supervisor and guard per site (C1/C6 guarded-site list, 482 sites, loaded 19 Dec 2026).
-- The rows were filled by a data update applied directly in Supabase; this file records the columns.
alter table meter_sites add column if not exists security_supervisor text, add column if not exists guard_name text;
