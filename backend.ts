// Chooses the data backend at build time.
//   VITE_BACKEND=cloudflare  -> MeterGuard Worker API (Cloudflare D1 + R2)   [new]
//   anything else            -> Supabase (previous backend, kept for rollback)
import { createClient as createSupabaseClient, type Session as SupabaseSession, type SupabaseClient } from '@supabase/supabase-js';
import { createClient as createMeterGuardClient } from './meterguardClient';

const env = (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env;
export const BACKEND: 'cloudflare' | 'supabase' = env.VITE_BACKEND === 'cloudflare' ? 'cloudflare' : 'supabase';
export type Session = SupabaseSession;

let shared: SupabaseClient | null = null;
/** Same signature as supabase-js createClient. In Cloudflare mode url/key are ignored and one shared client is returned. */
// The MeterGuard client implements the subset of the Supabase API the app uses, so it is typed as one.
export function createClient(url: string, key: string, options?: Parameters<typeof createSupabaseClient>[2]): SupabaseClient {
  if (BACKEND === 'cloudflare') return (shared ??= createMeterGuardClient(env.VITE_API_URL ?? '') as unknown as SupabaseClient);
  return createSupabaseClient(url, key, options);
}
