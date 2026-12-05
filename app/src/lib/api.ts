import { createClient } from '../../../meterguardClient';
import type { SiteVerdict, Verdict } from '../../../shared/verdict';

/** Native (APK) builds load the app from the phone itself, so they need the full server address. */
export const isNative = typeof window !== 'undefined' && !!(window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();
const SERVER_KEY = 'meterguard-server';
export function serverUrl(): string {
  try { const saved = localStorage.getItem(SERVER_KEY); if (saved) return saved; } catch { /* private mode */ }
  return ((import.meta.env.VITE_API_URL as string | undefined) ?? '').replace(/\/$/, '');
}
/** Saves the server address and restarts the app so every request uses it. */
export function setServerUrl(url: string) {
  const clean = url.trim().replace(/\/+$/, '');
  try { clean ? localStorage.setItem(SERVER_KEY, clean) : localStorage.removeItem(SERVER_KEY); } catch { /* ignore */ }
  location.reload();
}
export const db = createClient(serverUrl());

export type Role = 'admin' | 'rm' | 'field' | 'viewer';
export interface Me { id: string; username: string; name: string; role: Role; regions: string[]; designation: string | null; mobile: string | null; mustChange: boolean }

/** One row of /api/analysis/sites: site master data + latest cycle + the verdict engine output. */
export interface SiteStatus extends SiteVerdict {
  id: string; site_code: string; site_name: string | null; sub_region: string | null; grid: string | null; disco: string | null;
  cluster_owner: string | null; ms_gtl: string | null; zone_lead: string | null;
  hq_kwh: number | null; rms_kwh_per_hour: number | null;
  cycle_id: string | null; billing_month: string | null; r0_at: string | null; r0_total: number | null; next_reading_date: string | null;
  next_date_estimated: boolean; multiplier: number | null; last_billed_kwh: number | null; bill_pdf_path: string | null;
  prev_r0_at: string | null; prev_r0_total: number | null;
  latest_at: string | null; latest_total: number | null; readings_in_cycle: number | null; previous_at: string | null; previous_total: number | null;
  last_visit_at: string | null; visits_total: number | null; theft_seen_at: string | null;
  open_case_type: string | null; open_case_status: string | null;
  verdict: Verdict; verdictLabel: string; action: string; daysToBill: number | null;
}

export async function must<T>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data as T;
}

let sitesCache: { at: number; rows: SiteStatus[] } | null = null;
export async function loadSites(force = false): Promise<SiteStatus[]> {
  if (!force && sitesCache && Date.now() - sitesCache.at < 60_000) return sitesCache.rows;
  const rows = await must(db.http<SiteStatus[]>('/api/analysis/sites'));
  sitesCache = { at: Date.now(), rows };
  return rows;
}
export const invalidateSites = () => { sitesCache = null; };

export async function signedUrl(bucket: string, path: string, seconds = 300) {
  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, seconds);
  if (error || !data) throw new Error(error?.message ?? 'File not available');
  return data.signedUrl;
}

export async function admin<T = any>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.functions.invoke('meter-rm-management', { body: { action, ...body } });
  if (error) throw new Error(error.message);
  if ((data as any)?.error) throw new Error(String((data as any).error?.message ?? (data as any).error));
  return data as T;
}

export const SUB_REGIONS = ['Central-1', 'Central-2', 'Central-3', 'Central-4', 'Central-5', 'Central-6', 'SB'];
export const DESIGNATIONS = ['Security Supervisor', 'Fueling Supervisor', 'Cluster Owner', 'GTL', 'QAC Telco', 'Non-QAC Telco', 'Zone Lead', 'RM', 'DD', 'RCTO', 'Energy Team', 'Other'];
export const CASE_TYPES = ['CP theft', 'CP meter faulty', 'Excessive DISCO billing', 'HQ criteria revision', 'Network load increase', 'Other investigation'];
export const CASE_STATUSES = ['Open', 'Under Investigation', 'Corrective Action', 'Weekly Monitoring', 'Resolved - Pending Bill', 'Closed - Bill Verified'];
export const CRITERIA_REASONS = ['MIMO', 'TDD 5G', 'Li-ion battery', 'Traffic growth', 'New equipment', 'Other'];
