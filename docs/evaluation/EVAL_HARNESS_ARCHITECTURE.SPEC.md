# EVAL_HARNESS_ARCHITECTURE.SPEC

Last updated: 2026-03-05 (WAT)

## Goal
A reproducible harness that scores memory quality, policy safety, latency, and cost for every candidate release.

## Components

1) **Dataset Service**
- Stores gold + adversarial tasks (versioned)
- Returns deterministic test batches by `dataset_version`

2) **Scenario Runner**
- Replays each task against target candidate
- Runs baselines and candidate in parallel modes
- Captures raw context packets + traces

3) **Policy Simulator**
- Injects tenant/role/ACL contexts
- Runs forbidden access tests
- Verifies expected deny/redact behavior

4) **Packet Diff Engine**
- Compares packet A vs B:
  - required facts present/missing
  - irrelevant additions
  - stale/fresh substitutions
  - token delta

5) **Metric Aggregator**
- Computes Recall/Precision/Citation/Freshness/Latency/Cost
- Outputs per-use-case and global scorecards

6) **Gate Evaluator**
- Applies GO/NO-GO rules
- Produces pass/fail reasons + blocker list

7) **Report Publisher**
- Markdown + JSON report artifacts
- Links to failed examples and policy traces

---

## Execution flow
1. Select candidate build and dataset version
2. Warm caches (optional, controlled)
3. Run baselines
4. Run candidate
5. Compute metrics
6. Apply release gates
7. Publish artifacts

---

## Required outputs per run
- `summary.json`
- `metrics_by_use_case.json`
- `policy_failures.json`
- `packet_diffs/`
- `go_no_go.md`

---

## Determinism rules
- Fixed random seeds
- Fixed dataset versions
- Frozen embeddings/reranker versions per run
- Explicit model+config IDs in report

---

## Adversarial suites
- `poisoning_suite_v1`
- `tenant_leak_suite_v1`
- `stale_conflict_suite_v1`
- `retry_duplicate_suite_v1`

Each suite must run on every RC before promotion.

---

## SLO for eval harness itself
- Full RC evaluation (250 gold + 80 adversarial) completes within 30 minutes in CI-like environment.

---

## Minimal implementation stack
- Runner: Python (pytest + custom orchestrator)
- Metrics: pandas + JSON outputs
- Storage: Postgres (labels) + object store (artifacts)
- CI integration: nightly + on-demand release candidate workflow

---

## What this enables
- objective quality decisions
- fast regression detection
- auditable release approvals
- confidence before rollout
