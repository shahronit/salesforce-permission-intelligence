import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  use: { baseURL: 'http://127.0.0.1:5173', headless: true },
  webServer: [
    {
      command: 'npm run start:test -w @spi/server',
      port: 4318,
      reuseExistingServer: false,
    },
    {
      command: 'npm run dev -w @spi/web',
      port: 5173,
      reuseExistingServer: false,
      env: { ...process.env, SPI_PROXY: 'http://127.0.0.1:4318' },
    },
  ],
});
