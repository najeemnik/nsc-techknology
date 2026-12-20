import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: 'client',
  build: {
    outDir: '../dist-client',
    emptyOutDir: true,
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    // Arena preview runs under a sandbox host alias — accept it.
    allowedHosts: true,
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
});
