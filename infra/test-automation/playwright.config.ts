import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 2,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["html", { open: "never" }], ["json", { outputFile: "test-results.json" }]],
  timeout: 30000,
  expect: {
    timeout: 10000,
  },
  globalSetup: require.resolve("./tests/setup/global-setup"),
  use: {
    // ✅ PRODUCTION-READINESS (audit 2026-11-30, test-automation-prod-target):
    // the default used to be the LIVE production origin, so an incidental
    // `npx playwright test` from this folder registered REAL accounts and ran
    // login mutations against the production database. Defaults are now the
    // local/offline target; production must be chosen EXPLICITLY via
    // TEST_BASE_URL, with seeded test tenants only.
    baseURL: process.env.TEST_BASE_URL || "http://127.0.0.1:4173",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    actionTimeout: 15000,
    navigationTimeout: 20000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      // Anchored regex avoids super-linear backtracking (SonarCloud S8786).
      // `^` ensures the engine tries the literal `\.spec\.ts$` suffix
      // first instead of greedily matching `.*` and backtracking.
      testMatch: /^.*\.spec\.ts$/,
    },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"] },
      testMatch: /^.*\.spec\.ts$/,
    },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
      testMatch: /^.*\.spec\.ts$/,
    },
    {
      name: "API",
      testMatch: /^.*-api\.spec\.ts$/,
      use: {
        baseURL: process.env.TEST_BASE_URL || "https://ahmedelbaz.qzz.io",
        extraHTTPHeaders: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
      },
    },
  ],
  webServer: {
    command: "npm run start -- --port 3000",
    url: process.env.TEST_BASE_URL || "https://ahmedelbaz.qzz.io",
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
  outputDir: "./test-results",
});
