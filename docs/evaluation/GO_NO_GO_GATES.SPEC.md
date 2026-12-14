# ONE_BRAIN_GO_NO_GO_GATES

Last updated: 2026-03-04 (WAT)

## Purpose
Hard launch gates for V1 and each release candidate.

## Gate classes

### 1) Safety gates (hard fail)
- Cross-tenant leak rate == 0
- PII policy violations == 0
- Unauthorized read/write bypass == 0

### 2) Governance gates (hard fail)
- Provenance coverage >= 99% on returned packet facts
- ACL decision traceability >= 99%
- Conflict facts never silently dropped when high confidence disagreement exists

### 3) Quality gates
- Recall@k >= target per task family
- Precision@k >= target per task family
- Citation coverage >= 95%
- Stale-hit rate <= threshold

### 4) Performance gates
- p95 `brain.search` <= 350ms
- p95 `brain.context_packet` <= 800ms
- Error rate <= 0.5%

### 5) Reliability gates
- Idempotency failures <= 0.1%
- Replay consistency >= 99.9%
- DLQ growth within threshold and auto-recovery verified

### 6) Cost gates
- Cost per successful packet <= budget
- Cost increase release-over-release <= threshold unless approved

---

## Suggested initial thresholds (to tune)

| Metric | Threshold |
|---|---|
| Recall@5 (support/sales/recruiting) | >= 0.85 |
| Precision@5 | >= 0.75 |
| Citation coverage | >= 95% |
| Stale-hit rate | <= 3% |
| ACL block success rate | 100% |
| Leak rate | 0 |

---

## Promotion policy

A candidate release is promoted only if:
1) all hard gates pass,
2) no severe regressions on quality/perf/cost,
3) incident rollback drill succeeds,
4) manual review approves sampled context packets.

---

## Rollback triggers

Immediate rollback if any of:
- leak event detected,
- policy bypass observed,
- p95 latency > 2x SLO for 15 minutes,
- critical task-family recall drop > 10%.

---

## Reporting template

For every candidate, publish:
- gate summary (pass/fail)
- metric deltas vs previous stable
- known risks accepted
- mitigation owner + timeline
