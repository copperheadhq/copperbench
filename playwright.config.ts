// UI checks for the built site (test/ui/*.ui.ts), run by `npm run test:ui`.
//
// Each project is one screen size, chosen at the layout's breakpoints: phones,
// the 640 px card layout, the 900 px point where the sidebar folds into a top
// bar, and the desktop widths where the leaderboard drops and restores
// columns. Every check runs at every size.
//
// The checks drive a real browser, so they live apart from `npm test`, which
// stays offline and browser-free. They read their own build, site/dist-ui,
// through scripts/serve-site.mjs; `npm run test:ui` builds it first, with
// SITE_URL at the local server so the 404 page's absolute links resolve,
// and leaves the production build in site/dist alone. Set PW_CHANNEL=chrome
// to use an installed Google Chrome instead of `npx playwright install
// chromium`.

import { defineConfig } from '@playwright/test';

// Must match SITE_URL in the test:ui script, which bakes it into the 404
// page's absolute links. An uncommon port, and never an existing server: a
// server already on the port may be serving some other build, and the checks
// would pass or fail against the wrong site.
const PORT = 4483;

const SCREENS: Array<{ name: string; width: number; height: number; mobile?: boolean }> = [
  { name: 'phone-375', width: 375, height: 812, mobile: true },
  { name: 'phone-430', width: 430, height: 932, mobile: true },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'tablet-900', width: 900, height: 1200 },
  { name: 'laptop-1024', width: 1024, height: 768 },
  { name: 'laptop-1280', width: 1280, height: 800 },
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'desktop-1920', width: 1920, height: 1080 },
];

export default defineConfig({
  testDir: 'test/ui',
  testMatch: '**/*.ui.ts',
  outputDir: 'test-results/ui',
  fullyParallel: true,
  // The whole-page overflow scan walks every element; on the long pages, with
  // every screen size running at once, that can pass the 30 s default.
  timeout: 60_000,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel: process.env.PW_CHANNEL || undefined,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: SCREENS.map((s) => ({
    name: s.name,
    use: { viewport: { width: s.width, height: s.height }, isMobile: s.mobile ?? false, hasTouch: s.mobile ?? false },
  })),
  webServer: {
    command: `node scripts/serve-site.mjs --port ${PORT} --dir site/dist-ui`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
