import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Dev-only proxy so the dashboard (http://localhost:5173) can call the
// API (http://localhost:8080) as same-origin — avoids needing CORS on
// the backend (CLAUDE.md "Do not unnecessarily modify backend
// packages"; docs/12-DEVELOPMENT.md "Dashboard"). Production deploys
// are expected to serve the built dashboard behind the same
// origin/reverse proxy as the API for the same reason.
const API_PROXY_TARGET = process.env.VITE_API_URL ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: API_PROXY_TARGET,
        ws: true,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    globals: false,
  },
});
