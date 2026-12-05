import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API runs on the same Worker in production. In development, /api is proxied to `wrangler dev` (port 8787).
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:8787' }, fs: { allow: ['..'] } },
  build: { outDir: 'dist', sourcemap: false },
});
