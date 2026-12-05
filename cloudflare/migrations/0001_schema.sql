-- MeterGuard D1 schema (generated from src/tables.ts — do not edit by hand)
-- All timestamps are stored as UTC ISO-8601 text; booleans as 0/1; json as text.
PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS meter_sites (
  id TEXT NOT NULL,
  site_code TEXT NOT NULL,
  site_name TEXT,
  grid TEXT,
  sub_region TEXT,
  monthly_limit REAL,
  theft_disconnected_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cluster_owner TEXT,
  supervisor_name TEXT,
  site_severity TEXT,
  region TEXT,
  category TEXT,
  sharing_status TEXT,
  ms_gtl TEXT,
  zone_lead TEXT,
  revenue_category TEXT,
  criteria_source TEXT,
  monitoring_assigned INTEGER NOT NULL DEFAULT 0,
  pay_mode TEXT,
  priority TEXT,
  disco TEXT,
  investigation_reason TEXT,
  investigation_action TEXT,
  investigation_status TEXT,
  historical_units TEXT,
  breach_3_times INTEGER,
  breach_6_times INTEGER,
  assigned_source TEXT,
  PRIMARY KEY (id),
  UNIQUE (site_code),
  CHECK (monthly_limit IS NULL OR monthly_limit > 0)
);

CREATE TABLE IF NOT EXISTS meter_site_assignments (
  user_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  PRIMARY KEY (user_id, site_id)
);

CREATE TABLE IF NOT EXISTS meter_readings (
  id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  reading_at TEXT NOT NULL,
  peak REAL NOT NULL,
  off_peak REAL NOT NULL,
  photo_path TEXT NOT NULL,
  connection_status TEXT NOT NULL,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  supervisor_name TEXT,
  submitter_name TEXT,
  submitter_mobile TEXT,
  total_register REAL,
  peak_photo_path TEXT,
  off_peak_photo_path TEXT,
  total_photo_path TEXT,
  cp_theft_observed INTEGER,
  submitter_designation TEXT,
  gps_lat REAL,
  gps_lng REAL,
  gps_accuracy_m REAL,
  PRIMARY KEY (id),
  CHECK (peak >= 0),
  CHECK (off_peak >= 0),
  CHECK (connection_status IN ('disconnected','suspected','connected','unknown'))
);

CREATE TABLE IF NOT EXISTS meter_abs_history (
  id INTEGER NOT NULL,
  site_code TEXT NOT NULL,
  abs_month TEXT,
  billed_month TEXT,
  total_units REAL,
  category TEXT,
  PRIMARY KEY (id),
  UNIQUE (site_code, abs_month, billed_month)
);

CREATE TABLE IF NOT EXISTS cp_billing_history (
  site_id TEXT NOT NULL,
  billed_month TEXT NOT NULL,
  abs_month TEXT,
  total_units REAL,
  site_severity TEXT,
  region TEXT,
  sub_region TEXT,
  grid TEXT,
  PRIMARY KEY (site_id, billed_month)
);

CREATE TABLE IF NOT EXISTS cp_billing_history_backup_20261027 (
  site_id TEXT NOT NULL,
  billed_month TEXT NOT NULL,
  abs_month TEXT,
  total_units REAL,
  site_severity TEXT,
  region TEXT,
  sub_region TEXT,
  grid TEXT,
  PRIMARY KEY (site_id, billed_month)
);

CREATE TABLE IF NOT EXISTS mg_billing_history_staging_2025_2026 (
  site_id TEXT NOT NULL,
  billed_month TEXT NOT NULL,
  total_units REAL,
  excessive_units REAL,
  variance_percentage REAL,
  unit_category TEXT,
  PRIMARY KEY (site_id, billed_month)
);

CREATE TABLE IF NOT EXISTS mg_c6_billing (
  site_id TEXT NOT NULL,
  grid TEXT,
  revenue TEXT,
  owner TEXT,
  final_reason TEXT,
  verification TEXT,
  hb_months TEXT,
  jan_flag TEXT,
  feb_flag TEXT,
  mar_flag TEXT,
  apr_flag TEXT,
  may_flag TEXT,
  jun_flag TEXT,
  jul_flag TEXT,
  aug_flag TEXT,
  mar_units TEXT,
  apr_units TEXT,
  may_units TEXT,
  jun_units TEXT,
  jul_units TEXT,
  aug_units TEXT,
  sep_units TEXT,
  hq_locked TEXT,
  rms_criteria TEXT,
  aug_vs_rms TEXT,
  management_action TEXT,
  field_remarks TEXT,
  action_category TEXT,
  PRIMARY KEY (site_id)
);

CREATE TABLE IF NOT EXISTS mg_c6_rms_actions_202608 (
  site_id TEXT NOT NULL,
  grid TEXT,
  billed_kwh REAL,
  rms_kwh REAL,
  rms_excess_kwh REAL,
  months_over_6k INTEGER,
  workstream TEXT,
  evidence_status TEXT,
  original_reason TEXT,
  priority_score REAL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id)
);

CREATE TABLE IF NOT EXISTS mg_hq_high_billing_2026 (
  site_id TEXT NOT NULL,
  bill_month TEXT NOT NULL,
  grid TEXT,
  region TEXT,
  sub_region TEXT,
  bill_payment_mode TEXT,
  site_type TEXT,
  site_technology TEXT,
  sharing_status TEXT,
  disco TEXT,
  site_status TEXT,
  billed_units REAL,
  bill_amount REAL,
  final_criteria_kwh REAL,
  excessive_units REAL,
  variance_pct REAL,
  unit_category TEXT,
  site_category TEXT,
  source_file TEXT DEFAULT 'High Billing history HQ report.xlsx',
  imported_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id, bill_month)
);

CREATE TABLE IF NOT EXISTS mg_hq_billing_history (
  site_id TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  sub_region TEXT,
  grid TEXT,
  billed_kwh REAL NOT NULL,
  hq_criteria_kwh REAL,
  billing_status TEXT,
  investigation_reason TEXT,
  source_file TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id, billing_month),
  CHECK (billed_kwh >= 0)
);

CREATE TABLE IF NOT EXISTS mg_field_visits (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  grid TEXT NOT NULL,
  visited_at TEXT NOT NULL,
  total_kwh REAL NOT NULL,
  peak_kwh REAL,
  offpeak_kwh REAL,
  locked_monthly_units REAL,
  criteria_days REAL,
  previous_visit_id TEXT,
  elapsed_hours REAL,
  consumed_kwh REAL,
  hourly_kwh REAL,
  expected_kwh_hour REAL,
  deviation_pct REAL,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (id),
  CHECK (total_kwh >= 0),
  CHECK (peak_kwh IS NULL OR peak_kwh >= 0),
  CHECK (offpeak_kwh IS NULL OR offpeak_kwh >= 0),
  CHECK (criteria_days IS NULL OR criteria_days > 0)
);

CREATE TABLE IF NOT EXISTS mg_investigation_cases (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  grid TEXT NOT NULL,
  visit_id TEXT,
  case_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Open',
  suspected_party TEXT,
  meter_verified INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL,
  technical_data TEXT NOT NULL DEFAULT '{}',
  evidence_paths TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (id),
  CHECK (case_type IN ('theft','criteria','meter_fault')),
  CHECK (status IN ('Open','Under Investigation','Resolved','Closed'))
);

CREATE TABLE IF NOT EXISTS mg_site_master (
  site_id TEXT NOT NULL,
  revenue_category TEXT,
  site_group TEXT,
  site_terrain TEXT,
  technology TEXT,
  sub_region TEXT,
  sharing_status TEXT,
  dg_status TEXT,
  cluster_owner TEXT,
  ms_gtl TEXT,
  zone_lead TEXT,
  hub_status TEXT,
  dependent_sites TEXT,
  grid TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id)
);

CREATE TABLE IF NOT EXISTS meter_rms_criteria (
  site_code TEXT NOT NULL,
  hourly_kwh REAL NOT NULL,
  total_load_a REAL,
  actual_load_a REAL,
  bb_charging_a REAL,
  power_systems INTEGER,
  rms_vendor TEXT,
  source TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_code),
  CHECK (hourly_kwh > 0)
);

CREATE TABLE IF NOT EXISTS mg_master_billing_consumption (
  site_id TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  billed_kwh REAL NOT NULL,
  bill_amount_pkr REAL,
  source TEXT NOT NULL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id, billing_month),
  CHECK (billed_kwh >= 0)
);

CREATE TABLE IF NOT EXISTS mg_master_rms_consumption (
  site_id TEXT NOT NULL,
  rms_kwh REAL NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id),
  CHECK (rms_kwh >= 0)
);

CREATE TABLE IF NOT EXISTS mg_master_rms_consumption_monthly_archive (
  site_id TEXT NOT NULL,
  reading_month TEXT NOT NULL,
  rms_kwh REAL,
  source TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id, reading_month)
);

CREATE TABLE IF NOT EXISTS mg_master_hq_locked_criteria (
  site_id TEXT NOT NULL,
  locked_kwh REAL NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id),
  CHECK (locked_kwh >= 0)
);

CREATE TABLE IF NOT EXISTS mg_master_hq_locked_criteria_monthly_archive (
  site_id TEXT NOT NULL,
  effective_month TEXT NOT NULL,
  locked_kwh REAL,
  source TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id, effective_month)
);

CREATE TABLE IF NOT EXISTS mg_case_action_register (
  id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  grid TEXT NOT NULL,
  case_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Open',
  owner_name TEXT NOT NULL,
  due_date TEXT,
  investigation_findings TEXT DEFAULT '',
  corrective_action TEXT DEFAULT '',
  evidence_reference TEXT DEFAULT '',
  latest_followup_at TEXT,
  latest_followup_notes TEXT DEFAULT '',
  consumption_normalized INTEGER DEFAULT 0,
  bill_settled INTEGER DEFAULT 0,
  bill_settlement_reference TEXT DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (id),
  UNIQUE (site_id),
  CHECK (case_type IN ('CP theft','CP meter faulty','Excessive DISCO billing','HQ criteria revision','Network load increase','Other investigation')),
  CHECK (status IN ('Open','Under Investigation','Corrective Action','Weekly Monitoring','Resolved - Pending Bill','Closed - Bill Verified')),
  CHECK (status <> 'Closed - Bill Verified' OR (consumption_normalized = 1 AND bill_settled = 1 AND length(trim(bill_settlement_reference)) > 0 AND length(trim(evidence_reference)) > 0))
);

CREATE TABLE IF NOT EXISTS mg_meter_replacements (
  site_id TEXT NOT NULL,
  sub_region TEXT NOT NULL,
  replaced_at TEXT,
  status TEXT NOT NULL DEFAULT 'replaced',
  note TEXT,
  source_file TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (site_id),
  CHECK (status IN ('replaced','meter_ok'))
);

CREATE TABLE IF NOT EXISTS meter_billing_cycles (
  id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  reading_date TEXT,
  issuance_date TEXT,
  next_reading_date TEXT,
  next_date_estimated INTEGER NOT NULL DEFAULT 1,
  baseline_total REAL,
  multiplier REAL NOT NULL DEFAULT 1,
  last_billed_kwh REAL,
  hq_kwh REAL,
  rms_kwh REAL,
  high_billing INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  consumer_id TEXT,
  baseline_peak REAL,
  baseline_offpeak REAL,
  bill_pdf_path TEXT,
  bill_pdf_page INTEGER,
  PRIMARY KEY (id),
  UNIQUE (site_id, billing_month),
  CHECK (substr(billing_month, 9, 2) = '01'),
  CHECK (baseline_total IS NULL OR baseline_total >= 0),
  CHECK (multiplier > 0),
  CHECK (last_billed_kwh IS NULL OR last_billed_kwh >= 0),
  CHECK (hq_kwh IS NULL OR hq_kwh >= 0),
  CHECK (rms_kwh IS NULL OR rms_kwh >= 0),
  CHECK (next_reading_date IS NULL OR reading_date IS NULL OR next_reading_date > reading_date),
  CHECK (bill_pdf_page IS NULL OR bill_pdf_page > 0)
);

CREATE TABLE IF NOT EXISTS criteria_revisions (
  id TEXT NOT NULL,
  site_code TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_by_name TEXT,
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  current_kwh REAL,
  proposed_kwh REAL NOT NULL,
  reason TEXT NOT NULL,
  reason_detail TEXT,
  l1_kw REAL,
  l2_kw REAL,
  l3_kw REAL,
  rms_kwh_per_hour REAL,
  battery_ah REAL,
  charging_coefficient REAL,
  equipment TEXT,
  omo_details TEXT,
  evidence_paths TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'Pending',
  approved_kwh REAL,
  decided_by TEXT,
  decided_by_name TEXT,
  decided_at TEXT,
  decision_note TEXT,
  PRIMARY KEY (id),
  CHECK (reason IN ('MIMO','TDD 5G','Li-ion battery','Traffic growth','New equipment','Other')),
  CHECK (status IN ('Pending','Approved','Rejected')),
  CHECK (proposed_kwh > 0),
  CHECK (approved_kwh IS NULL OR approved_kwh > 0)
);

-- ---------- users, sessions, regional access ----------
CREATE TABLE IF NOT EXISTS app_users (
  id TEXT NOT NULL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,       -- e.g. c1rm, admin, field-c6
  email TEXT COLLATE NOCASE,
  full_name TEXT NOT NULL,
  designation TEXT,                                  -- Security Supervisor, Fueling Supervisor, CO, GTL, QAC Telco, RM, DD, RCTO ...
  mobile TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin','rm','field','viewer')),
  password_hash TEXT NOT NULL,                       -- pbkdf2$... or bcrypt $2... (migrated, upgraded on first login)
  must_change_password INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- '*' grants every sub-region. Admins see everything regardless.
CREATE TABLE IF NOT EXISTS user_regions (
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  sub_region TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (user_id, sub_region)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS app_config (
  key TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  user_id TEXT, action TEXT NOT NULL, target TEXT, detail TEXT
);

-- ---------- site -> sub-region lookup used for regional access ----------
-- Replaces the per-row RLS function meter_can_access_code(), which caused statement timeouts.
-- region_key normalises 'Central-1', 'C-1', 'C1', 'central 1' -> '1' and 'SB' -> 'sb'.
-- meter_sites is authoritative; mg_site_master fills sites that are not monitored yet.
CREATE TABLE IF NOT EXISTS site_scope (
  site_code TEXT NOT NULL PRIMARY KEY,
  site_uuid TEXT,
  region_key TEXT
);
CREATE INDEX IF NOT EXISTS site_scope_region ON site_scope(region_key, site_code);
CREATE INDEX IF NOT EXISTS site_scope_uuid ON site_scope(site_uuid);
CREATE TRIGGER IF NOT EXISTS meter_sites_scope_ins AFTER INSERT ON meter_sites BEGIN
  INSERT INTO site_scope (site_code, site_uuid, region_key) VALUES (NEW.site_code, NEW.id, (SELECT CASE WHEN k GLOB 'c[0-9]*' THEN substr(k, 2) ELSE k END FROM (SELECT replace(replace(replace(lower(trim(NEW.sub_region)), 'central', ''), ' ', ''), '-', '') AS k)))
  ON CONFLICT (site_code) DO UPDATE SET site_uuid = excluded.site_uuid, region_key = coalesce(excluded.region_key, site_scope.region_key);
END;
CREATE TRIGGER IF NOT EXISTS meter_sites_scope_upd AFTER UPDATE OF site_code, sub_region, id ON meter_sites BEGIN
  INSERT INTO site_scope (site_code, site_uuid, region_key) VALUES (NEW.site_code, NEW.id, (SELECT CASE WHEN k GLOB 'c[0-9]*' THEN substr(k, 2) ELSE k END FROM (SELECT replace(replace(replace(lower(trim(NEW.sub_region)), 'central', ''), ' ', ''), '-', '') AS k)))
  ON CONFLICT (site_code) DO UPDATE SET site_uuid = excluded.site_uuid, region_key = coalesce(excluded.region_key, site_scope.region_key);
END;
CREATE TRIGGER IF NOT EXISTS site_master_scope_ins AFTER INSERT ON mg_site_master BEGIN
  INSERT INTO site_scope (site_code, region_key) VALUES (NEW.site_id, (SELECT CASE WHEN k GLOB 'c[0-9]*' THEN substr(k, 2) ELSE k END FROM (SELECT replace(replace(replace(lower(trim(NEW.sub_region)), 'central', ''), ' ', ''), '-', '') AS k)))
  ON CONFLICT (site_code) DO UPDATE SET region_key = coalesce(site_scope.region_key, excluded.region_key);
END;
CREATE TRIGGER IF NOT EXISTS site_master_scope_upd AFTER UPDATE OF site_id, sub_region ON mg_site_master BEGIN
  INSERT INTO site_scope (site_code, region_key) VALUES (NEW.site_id, (SELECT CASE WHEN k GLOB 'c[0-9]*' THEN substr(k, 2) ELSE k END FROM (SELECT replace(replace(replace(lower(trim(NEW.sub_region)), 'central', ''), ' ', ''), '-', '') AS k)))
  ON CONFLICT (site_code) DO UPDATE SET region_key = CASE WHEN site_scope.site_uuid IS NULL THEN excluded.region_key ELSE site_scope.region_key END;
END;

-- ---------- indexes ----------
CREATE INDEX IF NOT EXISTS meter_readings_site_date ON meter_readings(site_id, reading_at);
CREATE INDEX IF NOT EXISTS meter_readings_date ON meter_readings(reading_at);
CREATE INDEX IF NOT EXISTS billing_cons_month ON mg_master_billing_consumption(billing_month);
CREATE INDEX IF NOT EXISTS hq_billing_month ON mg_hq_billing_history(billing_month);
CREATE INDEX IF NOT EXISTS hq_high_month ON mg_hq_high_billing_2026(bill_month);
CREATE INDEX IF NOT EXISTS cp_hist_month ON cp_billing_history(billed_month);
CREATE INDEX IF NOT EXISTS field_visits_site ON mg_field_visits(site_id, visited_at);
CREATE INDEX IF NOT EXISTS inv_cases_site ON mg_investigation_cases(site_id, created_at);
CREATE INDEX IF NOT EXISTS cycles_site_month ON meter_billing_cycles(site_id, billing_month);
CREATE INDEX IF NOT EXISTS criteria_rev_status ON criteria_revisions(status, requested_at);
CREATE INDEX IF NOT EXISTS readings_creator ON meter_readings(created_by, reading_at);

-- ---------- evidence integrity (same rules as the PostgreSQL triggers) ----------
CREATE TRIGGER IF NOT EXISTS meter_readings_no_update BEFORE UPDATE ON meter_readings
BEGIN SELECT RAISE(ABORT, 'Submitted meter readings are immutable'); END;
CREATE TRIGGER IF NOT EXISTS meter_readings_no_delete BEFORE DELETE ON meter_readings
BEGIN SELECT RAISE(ABORT, 'Submitted meter readings are immutable'); END;
CREATE TRIGGER IF NOT EXISTS meter_readings_validate BEFORE INSERT ON meter_readings
WHEN EXISTS (
  SELECT 1 FROM (SELECT peak, off_peak FROM meter_readings
                 WHERE site_id = NEW.site_id AND reading_at < NEW.reading_at
                 ORDER BY reading_at DESC LIMIT 1) p
  WHERE NEW.peak < p.peak OR NEW.off_peak < p.off_peak)
BEGIN SELECT RAISE(ABORT, 'Meter reading lower than previous: meter replacement or rollover requires administrative review'); END;
CREATE TRIGGER IF NOT EXISTS mg_case_action_touch AFTER UPDATE ON mg_case_action_register
WHEN NEW.updated_at = OLD.updated_at
BEGIN UPDATE mg_case_action_register SET updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE id = NEW.id; END;

-- ---------- views (ported from PostgreSQL) ----------
CREATE VIEW IF NOT EXISTS mg_c6_canonical_cases AS
SELECT site_id, grid, final_reason, management_action,
  CASE
    WHEN coalesce(final_reason,'') LIKE '%cp electricity theft%' THEN 'CP theft'
    WHEN coalesce(final_reason,'') LIKE '%faulty%meter%' OR coalesce(final_reason,'') LIKE '%meter%fault%' OR coalesce(final_reason,'') LIKE '%meter%display%' THEN 'CP meter faulty'
    WHEN coalesce(final_reason,'') LIKE '%combined%billing%' OR coalesce(final_reason,'') LIKE '%lesco%' OR coalesce(final_reason,'') LIKE '%excessive unit%' OR coalesce(final_reason,'') LIKE '%billed units exceed rms%' THEN 'DISCO / billing discrepancy'
    WHEN coalesce(final_reason,'') LIKE '%network load increase%' OR coalesce(final_reason,'') LIKE '%criteria revision%' OR coalesce(final_reason,'') LIKE '%rms load above hq%' OR coalesce(final_reason,'') LIKE '%hq criteria above rms%' THEN 'HQ / load revision'
    ELSE 'Investigation required'
  END AS category
FROM mg_c6_billing;

CREATE VIEW IF NOT EXISTS mg_site_employee_billing AS
SELECT m.site_id, m.grid, m.sub_region, m.cluster_owner, m.ms_gtl, m.zone_lead, m.revenue_category, m.site_group,
  b.final_reason, b.verification, b.action_category, b.management_action, b.hb_months,
  b.mar_units, b.apr_units, b.may_units, b.jun_units, b.jul_units, b.aug_units, b.sep_units
FROM mg_site_master m LEFT JOIN mg_c6_billing b ON trim(b.site_id) = m.site_id;

-- Billing-cycle forecast: R0 = bill baseline, R1/R2 = first two field readings inside the cycle.
-- Hours use julianday() differences on UTC ISO timestamps.
CREATE VIEW IF NOT EXISTS meter_cycle_forecast AS
WITH a AS (
  SELECT c.*, (SELECT r.id FROM meter_readings r
               WHERE r.site_id = c.site_id AND r.reading_at > c.reading_date AND r.reading_at < c.next_reading_date
                 AND r.total_register >= c.baseline_total
               ORDER BY r.reading_at, r.id LIMIT 1) AS r1_id
  FROM meter_billing_cycles c
), b AS (
  SELECT a.*, r1.reading_at AS r1_at, r1.total_register AS r1_total,
    (SELECT r.id FROM meter_readings r
     WHERE r.site_id = a.site_id AND r.reading_at > r1.reading_at AND r.reading_at < a.next_reading_date
       AND r.total_register >= r1.total_register
     ORDER BY r.reading_at, r.id LIMIT 1) AS r2_id
  FROM a LEFT JOIN meter_readings r1 ON r1.id = a.r1_id
), q AS (
  SELECT b.*, r2.reading_at AS r2_at, r2.total_register AS r2_total,
    CASE WHEN r2.id IS NOT NULL
      THEN (r2.total_register - b.r1_total) * b.multiplier / NULLIF((julianday(r2.reading_at) - julianday(b.r1_at)) * 24, 0)
      ELSE (b.r1_total - b.baseline_total) * b.multiplier / NULLIF((julianday(b.r1_at) - julianday(b.reading_date)) * 24, 0)
    END AS rate
  FROM b LEFT JOIN meter_readings r2 ON r2.id = b.r2_id
)
SELECT id, site_id, billing_month, reading_date, issuance_date, next_reading_date, next_date_estimated, baseline_total,
  multiplier, last_billed_kwh, hq_kwh, rms_kwh, high_billing, created_at, r1_id, r1_at, r1_total, r2_id, r2_at, r2_total,
  CASE WHEN rate >= 0 THEN rate END AS actual_kwh_per_hour,
  CASE WHEN rate >= 0 AND next_reading_date IS NOT NULL
    THEN round((coalesce(r2_total, r1_total) - baseline_total) * multiplier
               + rate * (julianday(next_reading_date) - julianday(coalesce(r2_at, r1_at))) * 24, 2)
  END AS projected_kwh,
  bill_pdf_path, consumer_id, baseline_peak, baseline_offpeak, bill_pdf_page
FROM q;
