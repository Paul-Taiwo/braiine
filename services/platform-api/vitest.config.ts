import { defineConfig } from "vitest/config";

// Integration tests against a shared Postgres — run test files serially so they
// don't contend on the same rows and flake under parallel CI.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
