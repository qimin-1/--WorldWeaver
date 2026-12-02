import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/**
 * The dev server proxies the API to the centre so the browser sees one origin — the same shape as
 * production, where the server serves the built files itself. A cross-origin dev setup would hide
 * cookie and CORS mistakes until deploy.
 */
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8080', changeOrigin: true },
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    // Source maps for a local operator tool; they are not shipped to third parties.
    sourcemap: true,
    /**
     * The design-review prototype is a second entry, not the product page. It shares the same
     * store/API/WebSocket, so the reviewer sees the real projection while the production scene
     * stays untouched until the design is approved.
     */
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        prototype: fileURLToPath(new URL('./prototype.html', import.meta.url)),
      },
    },
  },
});
