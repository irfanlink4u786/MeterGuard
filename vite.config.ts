import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  // Cloudflare backend: the dashboards still check for the old Supabase settings before connecting,
  // so give them harmless placeholders. The real connection is chosen in backend.ts.
  if ((process.env.VITE_BACKEND || env.VITE_BACKEND) === 'cloudflare') {
    process.env.VITE_SUPABASE_URL ||= 'cloudflare';
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||= 'cloudflare';
  }
  return { plugins: [react()] };
});
