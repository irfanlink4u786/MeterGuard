import type { CapacitorConfig } from '@capacitor/cli';

// Android app wrapper for the MeterGuard web app (built into dist/).
// The phone asks for the server address once at first launch (or set VITE_API_URL when building).
const config: CapacitorConfig = {
  appId: 'pk.meterguard.field',
  appName: 'MeterGuard',
  webDir: 'dist',
  android: { allowMixedContent: false },
  server: { androidScheme: 'https' },
};

export default config;
