import { defineConfig } from "./apps/web/node_modules/@playwright/test/index.mjs";
export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  use: { baseURL: "http://localhost:3015", headless: true },
  webServer: {
    command: "pnpm --filter @self-hosted-ci/web dev --port 3015",
    url: "http://localhost:3015",
    reuseExistingServer: false,
    env: { NEXT_PUBLIC_API_URL: "http://localhost:4015" },
  },
});
