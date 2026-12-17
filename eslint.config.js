import js from "@eslint/js";
import tseslint from "typescript-eslint";
import { noDirectContinuityWrite } from "./scripts/continuity-no-direct-write.js";

const continuityFixtureFiles = [
  "eval_harness/src/continuation_runner.test.ts",
  "eval_harness/src/continuation_scale.test.ts",
  "eval_harness/src/continuation_scope.test.ts",
  "eval_harness/src/continuity_decision_history_native.test.ts",
  "eval_harness/src/continuity_live_api.test.ts",
  "eval_harness/src/continuity_retry.test.ts",
  "eval_harness/src/continuity_statement_log.test.ts",
  "eval_harness/src/continuity_time.test.ts",
  "packages/memory-core/src/index.test.ts",
  "packages/one-brain/src/database.e2e.test.ts",
  "packages/one-brain/src/database.test.ts",
  "packages/one-brain/src/reembed.test.ts",
  "services/ingest-service/src/artifact-index-queue.test.ts",
  "services/ingest-service/src/connector-e2e.test.ts",
  "services/ingest-service/src/connector-sync.test.ts",
  "services/ingest-service/src/continuity-schema.integration.test.ts",
  "services/ingest-service/src/decision-revisions.integration.test.ts",
  "services/ingest-service/src/ingest.integration.test.ts",
  "services/ingest-service/src/server.test.ts",
  "services/ingest-service/src/slice4.integration.test.ts",
  "services/ingest-service/src/task-fact-revisions.integration.test.ts",
  "services/ingest-service/src/upload-continuity.integration.test.ts",
  "services/mcp-server/src/agent-revision.integration.test.ts",
  "services/mcp-server/src/capture.test.ts",
  "services/mcp-server/src/decision-continuity-boundary.integration.test.ts",
  "services/mcp-server/src/decision-history.integration.test.ts",
  "services/mcp-server/src/event-resource-acl.integration.test.ts",
  "services/mcp-server/src/evidence-trace.scope.integration.test.ts",
  "services/mcp-server/src/artifact-acl.integration.test.ts",
  "services/mcp-server/src/fact-continuity-boundary.integration.test.ts",
  "services/mcp-server/src/fact-history.acl.integration.test.ts",
  "services/mcp-server/src/handlers-state.resume.integration.test.ts",
  "services/mcp-server/src/http.access.test.ts",
  "services/mcp-server/src/http.hook.test.ts",
  "services/mcp-server/src/index.test.ts",
  "services/mcp-server/src/ingest-text-continuity.integration.test.ts",
  "services/mcp-server/src/possible-duplicates.acl.integration.test.ts",
  "services/mcp-server/src/search-visibility.integration.test.ts",
  "services/mcp-server/src/security.test.ts",
  "services/mcp-server/src/state-diff.operation.integration.test.ts",
  "services/mcp-server/src/state-diff.scope.integration.test.ts",
  "services/platform-api/src/modules/dashboard/dashboard.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/connector-artifact-takeover.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/folders/folder-continuity.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/import/skill-import-continuity.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-artifact-create.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-delete-retention.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-lifecycle-existence.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-list.scope.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-record-boundary.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-synced.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-search.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-acl.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-item-identity.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-task-continuity.e2e.test.ts",
  "services/platform-api/src/modules/knowledge/knowledge-transfer.e2e.test.ts",
  "services/platform-api/src/modules/tenants/tenants.service.test.ts"
];

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        process: "readonly",
        console: "readonly"
      }
    },
    rules: {
      "no-undef": "off"
    }
  },
  {
    files: ["packages/one-brain/src/*.cjs"],
    languageOptions: { globals: { module: "readonly", require: "readonly", process: "readonly" } },
    rules: { "@typescript-eslint/no-require-imports": "off" }
  },
  { files: ["**/*.{ts,tsx,js,mjs}"], plugins: { continuity: { rules: { "no-direct-write": noDirectContinuityWrite } } },
    rules: { "continuity/no-direct-write": "error" } },
  { files: ["packages/continuity-writes/**/*", "packages/db/prisma/migrations/**/*", ...continuityFixtureFiles],
    rules: { "continuity/no-direct-write": "off" } }
);
