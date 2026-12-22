import process from "node:process";
import { defineConfig } from "@playwright/test";

export const appOrigin = "http://127.0.0.1:4174";
export const testApiOrigin = "http://127.0.0.1:5100";

export default defineConfig({
  testDir: "./tests",
  outputDir: "./node_modules/.vite/playwright-results",
  reporter: "line",
  forbidOnly: Boolean(process.env.CI),
  use: {
    baseURL: appOrigin,
    browserName: "chromium",
    channel: process.env.PLAYWRIGHT_CHANNEL,
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    { name: "mobile", use: { viewport: { width: 320, height: 780 }, hasTouch: true } },
  ],
  webServer: {
    command: "vite build --outDir node_modules/.vite/playwright && vite preview --outDir node_modules/.vite/playwright --host 127.0.0.1 --port 4174 --strictPort",
    url: appOrigin,
    env: { VITE_API_BASE_URL: testApiOrigin },
    reuseExistingServer: false,
  },
});
