import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

// The API runs on the deployment host behind an SSH tunnel (loopback 18095 -> the server's 8095).
// Proxying keeps the browser same-origin, so the session cookie and the /ws upgrade work without
// CORS. Set WH_DEV_PROXY when the tunnel uses another local port.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const target = env.WH_DEV_PROXY || 'http://127.0.0.1:18095';

  return {
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': { target, changeOrigin: false },
        '/ws': { target: target.replace(/^http/, 'ws'), ws: true, changeOrigin: false },
      },
    },
    build: {
      target: 'es2022',
    },
  };
});
