import { defineConfig } from "@playwright/test";

const PORT = 5290;
/** A build of its own, so a test run never replaces the site in dist/. */
const SITE = "test-results/site";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  outputDir: "test-results/runs",
  fullyParallel: true,
  workers: 2,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [["list"]],
  // Software rendering is slow on a busy machine, so waits are generous.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://localhost:${PORT}/`,
    viewport: { width: 1440, height: 900 },
    // The lab starts driving by itself unless the visitor asks for less motion.
    // Tests want a still page; the ones about playback ask for motion.
    contextOptions: { reducedMotion: "reduce" },
    trace: "off",
    launchOptions: {
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
    },
  },
  webServer: {
    command: `npx vite build --outDir ${SITE} --emptyOutDir && npx vite preview --outDir ${SITE} --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    timeout: 120_000,
    reuseExistingServer: false,
  },
});
