import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serviceWorker } from './scripts/sw-plugin.ts';

const root = fileURLToPath(new URL('.', import.meta.url));
const cert = `${root}.certs/cert.pem`;
const key = `${root}.certs/key.pem`;
const https = fs.existsSync(cert) && fs.existsSync(key) ? { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } : undefined;

export default defineConfig({
  base: './',
  plugins: [serviceWorker(`${root}public`, ['index.html', 'send.html', 'receive.html'])],
  server: { host: true, port: 5173, https },
  preview: { host: true, port: 4173, https },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: `${root}index.html`,
        send: `${root}send.html`,
        receive: `${root}receive.html`,
      },
    },
  },
  worker: { format: 'es' },
  test: { include: ['test/**/*.test.ts'], testTimeout: 120_000 },
});
