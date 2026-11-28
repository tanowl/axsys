import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // The SPA is served under a path prefix (e.g. /axsys behind the shared
  // Traefik ingress), so asset URLs must carry the prefix too. BASE_URL then
  // resolves to '/axsys/' and the API client builds '/axsys/api/...' from it.
  base: '/axsys/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Dev only: proxy /axsys/api/* to Express (same path layout as prod)
      '/axsys/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
  build: {
    // Land the build where the server serves it from (server/client-dist), so a
    // local `npm run build` and the Docker image both honor the same location.
    outDir: '../server/client-dist',
    emptyOutDir: true,
    // Warn if any chunk > 1MB
    chunkSizeWarningLimit: 1000,
  },
});
