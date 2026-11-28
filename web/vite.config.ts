import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * API_PORT from the repo's .env (or the environment). Only that one value is read: Vite's own
 * loadEnv() on the root .env would also pick up NODE_ENV=development and bundle React's dev build.
 */
function apiPort(): string {
  const file = new URL('../.env', import.meta.url);
  const fromFile = existsSync(file) ? parseEnv(readFileSync(file, 'utf8'))['API_PORT'] : undefined;
  return process.env['API_PORT'] || fromFile || '3000';
}

/**
 * Same origin, no CORS: the browser only ever talks to this server, which proxies `/v1` to the API
 * (`pnpm dev`). In compose, nginx does the same job (web/nginx.conf.template).
 * 127.0.0.1, not localhost: on some machines localhost resolves to IPv6 ::1 first (WSL relay).
 */
export default defineConfig(() => {
  const proxy = { '/v1': `http://127.0.0.1:${apiPort()}` };
  return {
    plugins: [react(), tailwindcss()],
    server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true, proxy },
    test: {
      environment: 'jsdom',
      include: ['test/**/*.test.tsx'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
