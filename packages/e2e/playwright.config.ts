import { defineConfig, devices } from '@playwright/test';

// The window's tests (KaDesk's decision 62): Chromium loads the renderer's Vite dev server, and the fake core stands in for the core and the preload.
const CI = !!process.env.CI;
const PORT = 5299;
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  workers: 2,
  retries: 0,
  forbidOnly: CI,
  reporter: CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: {
    baseURL: BASE_URL,
    headless: true,
    trace: 'retain-on-failure',
  },
  // The page is laid out for a 1920 x 1000 inner area (docs/screen.md, "The inner size").
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1920, height: 1000 } } }],
  webServer: {
    command: `pnpm exec vite --config ../../apps/desktop/vite.renderer.config.mts --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: !CI,
    timeout: 60_000,
  },
});
