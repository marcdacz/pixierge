import { defineConfig, devices } from "@playwright/test";
// Docker Desktop can occupy 5174 on some machines; the default is unchanged.
const appPort = process.env.PX_APP_PORT ?? "5174";
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:6007",
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "npm run serve-storybook",
      url: "http://127.0.0.1:6007",
      reuseExistingServer: false,
    },
    {
      command: `npm run preview -- --port ${appPort} --bypass-lock`,
      url: `http://127.0.0.1:${appPort}`,
      reuseExistingServer: false,
    },
  ],
});
