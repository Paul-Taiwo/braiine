import { defineConfig } from "vitest/config";

// These are integration tests against a shared Postgres. Running test files in
// parallel lets them contend on the same tenant rows and flake in CI (e.g. the
// retention window test). Run files serially — correctness over a few seconds.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
