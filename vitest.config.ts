import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // Scheduler leadership uses database-wide advisory locks. Isolated test schemas share one
    // disposable database, so files run sequentially to avoid cross-file lock contention.
    fileParallelism: false,
    exclude: ["**/node_modules/**", "**/dist/**", "tests/e2e/**"],
  },
});
