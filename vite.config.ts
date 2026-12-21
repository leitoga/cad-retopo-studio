import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5190,
  },
  optimizeDeps: {
    exclude: ['occt-import-js'],
  },
  assetsInclude: ['**/*.wasm'],
});
