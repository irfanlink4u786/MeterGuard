// Single source of truth for the MeterGuard data model on Cloudflare D1.
// Column types follow the original Supabase (PostgreSQL) schema:
//   t = text, n = numeric (REAL), i = integer, b = boolean (0/1), d = date (YYYY-MM-DD),
//   ts = timestamptz (stored as UTC ISO-8601 'YYYY-MM-DDTHH:MM:SS.sssZ'), j = json, u = uuid (text)
// Access rules replace Supabase RLS and are enforced inside the Worker:
//   scope  : column that holds the site code (or meter_sites.id for 'siteUuid') used for regional filtering
//   read   : 'all' (any signed-in user, still region-scoped) | 'admin'
//   write  : list of operations allowed for non-admins; admins may do everything except where `immutable`
//   own    : column that must equal the caller's user id on insert (and on update for non-admins)

export type ColType = 't' | 'n' | 'i' | 'b' | 'd' | 'ts' | 'j' | 'u';
export type Op = 'insert' | 'update' | 'upsert' | 'delete';

export interface TableDef {
  cols: Record<string, ColType>;
  pk: string[];
  unique?: string[][];
  notNull?: string[];
  defaults?: Record<string, 'uuid' | 'now' | 'uid' | string | number | boolean>;
  scope?: { col: string; kind: 'siteCode' | 'siteUuid' };
  read?: 'all' | 'admin';
  write?: Op[];            // operations allowed for non-admin users
  adminWrite?: Op[];       // operations allowed for admins (default: all except delete on immutable)
  own?: string;
  immutable?: boolean;     // rows can never be updated or deleted (evidence)
  view?: boolean;          // read-only SQL view
  hidden?: boolean;        // archive tables: not reachable through the API
  newCols?: string[];      // columns added on Cloudflare (not present in Supabase; skipped by the export)
  newTable?: boolean;      // table added on Cloudflare (nothing to export)
}

const now = 'now';

export const TABLES: Record<string, TableDef> = {
  meter_sites: {
    cols: { id: 'u', site_code: 't', site_name: 't', grid: 't', sub_region: 't', monthly_limit: 'n', theft_disconnected_at: 'ts', created_at: 'ts', cluster_owner: 't', supervisor_name: 't', site_severity: 't', region: 't', category: 't', sharing_status: 't', ms_gtl: 't', zone_lead: 't', revenue_category: 't', criteria_source: 't', monitoring_assigned: 'b', pay_mode: 't', priority: 't', disco: 't', investigation_reason: 't', investigation_action: 't', investigation_status: 't', historical_units: 'j', breach_3_times: 'i', breach_6_times: 'i', assigned_source: 't' },
    pk: ['id'], unique: [['site_code']], notNull: ['site_code', 'created_at', 'monitoring_assigned'],
    defaults: { id: 'uuid', created_at: now, monitoring_assigned: false },
    scope: { col: 'site_code', kind: 'siteCode' }, read: 'all', write: [],
  },
  meter_site_assignments: {
    cols: { user_id: 'u', site_id: 'u' }, pk: ['user_id', 'site_id'], read: 'admin', write: [],
  },
  meter_readings: {
    cols: { id: 'u', site_id: 'u', reading_at: 'ts', peak: 'n', off_peak: 'n', photo_path: 't', connection_status: 't', notes: 't', created_by: 'u', created_at: 'ts', supervisor_name: 't', submitter_name: 't', submitter_mobile: 't', total_register: 'n', peak_photo_path: 't', off_peak_photo_path: 't', total_photo_path: 't', cp_theft_observed: 'b', submitter_designation: 't', gps_lat: 'n', gps_lng: 'n', gps_accuracy_m: 'n' },
    newCols: ['submitter_designation', 'gps_lat', 'gps_lng', 'gps_accuracy_m'],
    pk: ['id'], notNull: ['site_id', 'reading_at', 'peak', 'off_peak', 'photo_path', 'connection_status', 'created_by', 'created_at'],
    defaults: { id: 'uuid', created_at: now, created_by: 'uid' },
    scope: { col: 'site_id', kind: 'siteUuid' }, read: 'all', write: ['insert'], own: 'created_by', immutable: true,
  },
  meter_abs_history: {
    cols: { id: 'i', site_code: 't', abs_month: 'd', billed_month: 'd', total_units: 'n', category: 't' },
    pk: ['id'], unique: [['site_code', 'abs_month', 'billed_month']], notNull: ['site_code'],
    scope: { col: 'site_code', kind: 'siteCode' }, read: 'all', write: [],
  },
  cp_billing_history: {
    cols: { site_id: 't', billed_month: 'd', abs_month: 'd', total_units: 'n', site_severity: 't', region: 't', sub_region: 't', grid: 't' },
    pk: ['site_id', 'billed_month'], scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  cp_billing_history_backup_20261027: {
    cols: { site_id: 't', billed_month: 'd', abs_month: 'd', total_units: 'n', site_severity: 't', region: 't', sub_region: 't', grid: 't' },
    pk: ['site_id', 'billed_month'], hidden: true,
  },
  mg_billing_history_staging_2025_2026: {
    cols: { site_id: 't', billed_month: 'd', total_units: 'n', excessive_units: 'n', variance_percentage: 'n', unit_category: 't' },
    pk: ['site_id', 'billed_month'], hidden: true,
  },
  mg_c6_billing: {
    cols: { site_id: 't', grid: 't', revenue: 't', owner: 't', final_reason: 't', verification: 't', hb_months: 't', jan_flag: 't', feb_flag: 't', mar_flag: 't', apr_flag: 't', may_flag: 't', jun_flag: 't', jul_flag: 't', aug_flag: 't', mar_units: 't', apr_units: 't', may_units: 't', jun_units: 't', jul_units: 't', aug_units: 't', sep_units: 't', hq_locked: 't', rms_criteria: 't', aug_vs_rms: 't', management_action: 't', field_remarks: 't', action_category: 't' },
    pk: ['site_id'], scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_c6_rms_actions_202608: {
    cols: { site_id: 't', grid: 't', billed_kwh: 'n', rms_kwh: 'n', rms_excess_kwh: 'n', months_over_6k: 'i', workstream: 't', evidence_status: 't', original_reason: 't', priority_score: 'n', updated_at: 'ts' },
    pk: ['site_id'], defaults: { updated_at: now }, scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_hq_high_billing_2026: {
    cols: { site_id: 't', bill_month: 'd', grid: 't', region: 't', sub_region: 't', bill_payment_mode: 't', site_type: 't', site_technology: 't', sharing_status: 't', disco: 't', site_status: 't', billed_units: 'n', bill_amount: 'n', final_criteria_kwh: 'n', excessive_units: 'n', variance_pct: 'n', unit_category: 't', site_category: 't', source_file: 't', imported_at: 'ts' },
    pk: ['site_id', 'bill_month'], defaults: { imported_at: now, source_file: 'High Billing history HQ report.xlsx' },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_hq_billing_history: {
    cols: { site_id: 't', billing_month: 'd', sub_region: 't', grid: 't', billed_kwh: 'n', hq_criteria_kwh: 'n', billing_status: 't', investigation_reason: 't', source_file: 't', updated_at: 'ts' },
    pk: ['site_id', 'billing_month'], notNull: ['billed_kwh', 'updated_at'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_field_visits: {
    cols: { id: 'u', user_id: 'u', site_id: 't', grid: 't', visited_at: 'ts', total_kwh: 'n', peak_kwh: 'n', offpeak_kwh: 'n', locked_monthly_units: 'n', criteria_days: 'n', previous_visit_id: 'u', elapsed_hours: 'n', consumed_kwh: 'n', hourly_kwh: 'n', expected_kwh_hour: 'n', deviation_pct: 'n', notes: 't', created_at: 'ts' },
    pk: ['id'], notNull: ['user_id', 'site_id', 'grid', 'visited_at', 'total_kwh', 'created_at'], defaults: { id: 'uuid', created_at: now, user_id: 'uid' },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: ['insert'], own: 'user_id',
  },
  mg_investigation_cases: {
    cols: { id: 'u', user_id: 'u', site_id: 't', grid: 't', visit_id: 'u', case_type: 't', status: 't', suspected_party: 't', meter_verified: 'b', description: 't', technical_data: 'j', evidence_paths: 'j', created_at: 'ts' },
    pk: ['id'], notNull: ['user_id', 'site_id', 'grid', 'case_type', 'status', 'meter_verified', 'description', 'technical_data', 'evidence_paths', 'created_at'],
    defaults: { id: 'uuid', created_at: now, user_id: 'uid', meter_verified: false, status: 'Open', technical_data: '{}', evidence_paths: '{}' },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: ['insert'], own: 'user_id',
  },
  mg_site_master: {
    cols: { site_id: 't', revenue_category: 't', site_group: 't', site_terrain: 't', technology: 't', sub_region: 't', sharing_status: 't', dg_status: 't', cluster_owner: 't', ms_gtl: 't', zone_lead: 't', hub_status: 't', dependent_sites: 't', grid: 't', updated_at: 'ts' },
    pk: ['site_id'], defaults: { updated_at: now }, scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  meter_rms_criteria: {
    cols: { site_code: 't', hourly_kwh: 'n', total_load_a: 'n', actual_load_a: 'n', bb_charging_a: 'n', power_systems: 'i', rms_vendor: 't', source: 't', updated_at: 'ts' },
    newCols: ['total_load_a', 'actual_load_a', 'bb_charging_a', 'power_systems', 'rms_vendor', 'source'],
    pk: ['site_code'], notNull: ['hourly_kwh'], defaults: { updated_at: now },
    scope: { col: 'site_code', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_master_billing_consumption: {
    cols: { site_id: 't', billing_month: 'd', billed_kwh: 'n', bill_amount_pkr: 'n', source: 't', updated_at: 'ts' }, newCols: ['bill_amount_pkr'], pk: ['site_id', 'billing_month'], notNull: ['billed_kwh', 'source'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_master_rms_consumption: {
    cols: { site_id: 't', rms_kwh: 'n', source: 't', updated_at: 'ts' }, pk: ['site_id'], notNull: ['rms_kwh', 'source'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_master_rms_consumption_monthly_archive: {
    cols: { site_id: 't', reading_month: 'd', rms_kwh: 'n', source: 't', updated_at: 'ts' }, pk: ['site_id', 'reading_month'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_master_hq_locked_criteria: {
    cols: { site_id: 't', locked_kwh: 'n', source: 't', updated_at: 'ts' }, pk: ['site_id'], notNull: ['locked_kwh', 'source'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_master_hq_locked_criteria_monthly_archive: {
    cols: { site_id: 't', effective_month: 'd', locked_kwh: 'n', source: 't', updated_at: 'ts' }, pk: ['site_id', 'effective_month'], defaults: { updated_at: now },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  mg_case_action_register: {
    cols: { id: 'u', site_id: 't', grid: 't', case_type: 't', status: 't', owner_name: 't', due_date: 'd', investigation_findings: 't', corrective_action: 't', evidence_reference: 't', latest_followup_at: 'd', latest_followup_notes: 't', consumption_normalized: 'b', bill_settled: 'b', bill_settlement_reference: 't', created_by: 'u', created_at: 'ts', updated_at: 'ts' },
    pk: ['id'], unique: [['site_id']], notNull: ['site_id', 'grid', 'case_type', 'status', 'owner_name', 'created_by'],
    defaults: { id: 'uuid', created_at: now, updated_at: now, created_by: 'uid', status: 'Open', consumption_normalized: false, bill_settled: false, investigation_findings: '', corrective_action: '', evidence_reference: '', latest_followup_notes: '', bill_settlement_reference: '' },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: ['insert', 'update'], own: 'created_by',
  },
  mg_meter_replacements: {
    cols: { site_id: 't', sub_region: 't', replaced_at: 'd', status: 't', note: 't', source_file: 't', updated_at: 'ts' },
    pk: ['site_id'], notNull: ['sub_region', 'status'], defaults: { updated_at: now, status: 'replaced' },
    scope: { col: 'site_id', kind: 'siteCode' }, read: 'all', write: [],
  },
  meter_billing_cycles: {
    cols: { id: 'u', site_id: 'u', billing_month: 'd', reading_date: 'ts', issuance_date: 'd', next_reading_date: 'ts', next_date_estimated: 'b', baseline_total: 'n', multiplier: 'n', last_billed_kwh: 'n', hq_kwh: 'n', rms_kwh: 'n', high_billing: 'b', created_at: 'ts', consumer_id: 't', baseline_peak: 'n', baseline_offpeak: 'n', bill_pdf_path: 't', bill_pdf_page: 'i' },
    pk: ['id'], unique: [['site_id', 'billing_month']], notNull: ['site_id', 'billing_month', 'next_date_estimated', 'multiplier', 'high_billing', 'created_at'],
    defaults: { id: 'uuid', created_at: now, next_date_estimated: true, multiplier: 1, high_billing: true },
    scope: { col: 'site_id', kind: 'siteUuid' }, read: 'all', write: ['insert', 'update', 'upsert'],
  },
  criteria_revisions: {
    cols: { id: 'u', site_code: 't', requested_by: 'u', requested_by_name: 't', requested_at: 'ts', current_kwh: 'n', proposed_kwh: 'n', reason: 't', reason_detail: 't', l1_kw: 'n', l2_kw: 'n', l3_kw: 'n', rms_kwh_per_hour: 'n', battery_ah: 'n', charging_coefficient: 'n', equipment: 't', omo_details: 't', evidence_paths: 'j', status: 't', approved_kwh: 'n', decided_by: 'u', decided_by_name: 't', decided_at: 'ts', decision_note: 't' },
    pk: ['id'], notNull: ['site_code', 'requested_by', 'requested_at', 'proposed_kwh', 'reason', 'status', 'evidence_paths'],
    defaults: { id: 'uuid', requested_at: now, requested_by: 'uid', status: 'Pending', evidence_paths: '[]' },
    scope: { col: 'site_code', kind: 'siteCode' }, read: 'all', write: ['insert'], own: 'requested_by', newTable: true,
  },
  // ---- read-only views ----
  meter_cycle_forecast: {
    cols: { id: 'u', site_id: 'u', billing_month: 'd', reading_date: 'ts', issuance_date: 'd', next_reading_date: 'ts', next_date_estimated: 'b', baseline_total: 'n', multiplier: 'n', last_billed_kwh: 'n', hq_kwh: 'n', rms_kwh: 'n', high_billing: 'b', created_at: 'ts', r1_id: 'u', r1_at: 'ts', r1_total: 'n', r2_id: 'u', r2_at: 'ts', r2_total: 'n', actual_kwh_per_hour: 'n', projected_kwh: 'n', bill_pdf_path: 't', consumer_id: 't', baseline_peak: 'n', baseline_offpeak: 'n', bill_pdf_page: 'i' },
    pk: ['id'], view: true, scope: { col: 'site_id', kind: 'siteUuid' }, read: 'all',
  },
  mg_c6_canonical_cases: {
    cols: { site_id: 't', grid: 't', final_reason: 't', management_action: 't', category: 't' },
    pk: ['site_id'], view: true, scope: { col: 'site_id', kind: 'siteCode' }, read: 'all',
  },
  mg_site_employee_billing: {
    cols: { site_id: 't', grid: 't', sub_region: 't', cluster_owner: 't', ms_gtl: 't', zone_lead: 't', revenue_category: 't', site_group: 't', final_reason: 't', verification: 't', action_category: 't', management_action: 't', hb_months: 't', mar_units: 't', apr_units: 't', may_units: 't', jun_units: 't', jul_units: 't', aug_units: 't', sep_units: 't' },
    pk: ['site_id'], view: true, scope: { col: 'site_id', kind: 'siteCode' }, read: 'all',
  },
};

// Storage buckets (R2 prefixes). Same names and limits as the Supabase buckets.
export const BUCKETS: Record<string, { maxBytes: number; mime: string[] }> = {
  'meter-evidence': { maxBytes: 8 * 1024 * 1024, mime: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] },
  'mg-investigation-evidence': { maxBytes: 10 * 1024 * 1024, mime: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] },
  'meter-bills': { maxBytes: 20 * 1024 * 1024, mime: ['application/pdf'] },
};
