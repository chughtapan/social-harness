/** @file Vitest configuration for the load test. */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/load/**/*.spec.ts"],
    testTimeout: 300_000,
    // The measurements print as plain lines.
    disableConsoleIntercept: true,
  },
});
