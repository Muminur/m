import { defineConfig, devices } from "@playwright/test";

// The specs run against the Vite dev server in a plain browser; e2e/fixtures
// stands in for the Tauri backend.
//
// Not the app's 1420: that port may belong to `tauri dev` or to another
// checkout, and a run must only ever test the server it started itself.
const PORT = 1431;
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // One dev server and a small suite: more browsers gain little and cost memory.
  workers: 1,
  timeout: 30_000,
  // Vite compiles a lazy route on its first visit.
  expect: { timeout: 10_000 },
  // On CI, `github` also attaches each failed test to the run as an annotation,
  // with its name and error, which can be read without the log.
  reporter: [
    ["html", { open: "never" }],
    ["list"],
    ...(process.env.CI ? [["github"] as const] : []),
  ],
  use: {
    baseURL: BASE_URL,
    locale: "en-US",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      // PW_CHANNEL=msedge drives the installed Edge; unset means Playwright's Chromium.
      use: { ...devices["Desktop Chrome"], channel: process.env.PW_CHANNEL || undefined },
    },
  ],
  webServer: {
    command: `npm run dev -- --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
