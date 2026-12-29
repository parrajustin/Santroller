import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The app reads the firmware's .proto files straight from the repo (../../proto), so allow serving them
export default defineConfig({
  base: './',
  server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
  test: { environment: 'node' },
});
