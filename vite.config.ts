import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const host = process.env.TAURI_DEV_HOST;
export default defineConfig(({command}) => ({
  publicDir: command === 'build' ? false : 'public',
  ...(process.env.EXHIBITION_WORK_DIR ? { cacheDir: `${process.env.EXHIBITION_WORK_DIR}/vite-cache`, build: { outDir: `${process.env.EXHIBITION_WORK_DIR}/dist`, emptyOutDir: true } } : {}),
  plugins: [react()],
  clearScreen: false,
  server: {
    host: host || '0.0.0.0', port: 1420, strictPort: true,
    fs: { deny: ['**/.env', '**/.env.*', '**/*.{crt,pem,p12,pfx,key,mobileprovision}', '**/.git/**', '**/百度云', '**/百度云.json', '**/baidu-cloud.json', '**/tmp/.credentials/**'] },
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: { ignored: ['**/src-tauri/**', '**/public/zoomify/**', '**/assets/source-images/**', '**/tmp/**', '**/out/**'] },
  },
  test: { environment: 'node', include: ['src/**/*.test.ts'], maxWorkers: 2, minWorkers: 1 },
}));
