import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

/**
 * The browser talks to the platform server over HTTP + Socket.IO. In dev those
 * run on :4000, so both are proxied to keep the client code origin-relative and
 * identical in development and in the single-port production build.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@arl/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    // Listen on every interface (IPv4 and IPv6): `localhost` resolves to ::1 on
    // some hosts, and a 127.0.0.1-only listener would never answer them.
    host: true,
    proxy: {
      // 127.0.0.1 rather than localhost: the proxy runs in Node, which does not
      // fall back to the other address family when the first one is refused.
      '/api': { target: 'http://127.0.0.1:4000', changeOrigin: true },
      '/socket.io': { target: 'http://127.0.0.1:4000', ws: true },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
