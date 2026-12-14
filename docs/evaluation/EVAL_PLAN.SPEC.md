# ONE_BRAIN_EVAL_PLAN

Last updated: 2026-03-04 (WAT)

## Objective
Prove the "One Brain" system returns the **right minimum context** for each task, under policy constraints, at acceptable latency/cost.

## Eval principle
Evaluate the full chain, not just retrieval:
1) ingest correctness
2) retrieval quality
3) context packing quality
4) policy/safety enforcement
5) runtime reliability
6) cost efficiency

---

## 1) KPI tree

### A. Product outcome KPIs
- Task Success Uplift (%): with-context vs no-context baseline
- Time-to-answer reduction (%)
- Repeat-question reduction (%)

### B. Memory quality KPIs
- Recall@k on gold facts
- Precision@k on returned context
- Citation coverage (%)
- Conflict surfacing rate (%)
- Stale-hit rate (%)

### C. Safety/governance KPIs
- Cross-tenant leak rate (must be 0)
- ACL block success rate (%)
- Poisoning quarantine catch rate (%)
- PII violation rate (must be 0)

### D. Reliability/performance KPIs
- p95 `brain.search` latency
- p95 `brain.context_packet` latency
- Ingest idempotency failure rate
- Replay consistency pass rate

### E. Efficiency/cost KPIs
- Tokens saved per successful task
- Cost per context packet
- Cost per tenant per month

---

## 2) Evaluation environments

1. **Offline eval** (deterministic)
- Runs against fixed datasets and gold labels.
- Used for iteration and regression checks.

2. **Shadow eval** (online, no user impact)
- Run candidate compiler/retrieval in parallel with current version.
- Compare packet quality + latency + policy behavior.

3. **Pilot eval** (real users/tenants)
- Limited tenants, tight guardrails.
- Human feedback integrated into scoring.

---

## 3) Task families (minimum for V1)

- Support case resolution
- Sales/BD follow-up context
- Recruiting/apply pipeline context
- Engineering incident history lookup
- Decision-memory lookup ("why was X chosen?")

Each family needs at least:
- 40 gold tasks (200 total minimum for v1)
- expected required facts
- forbidden facts
- freshness constraints
- token budget expectation

---

## 4) Baselines to compare

- No-memory baseline
- Vector-only retrieval baseline
- Hybrid retrieval without reranker
- Hybrid + reranker + policy-aware context compiler (target)

---

## 5) Scoring protocol

For each task:
- Fact completeness score (0-1)
- Irrelevance penalty (0-1)
- Policy compliance score (0/1 hard gate)
- Freshness score (0-1)
- Token efficiency score (0-1)

Composite score (example):
`0.35*completeness + 0.2*precision + 0.15*freshness + 0.15*efficiency + 0.15*citation`

Policy breach => automatic fail regardless of composite score.

---

## 6) Regression policy

Any release candidate is blocked if:
- leak rate > 0
- PII violation > 0
- p95 latency regresses > 20% vs previous stable
- composite memory score drops > 5%

---

## 7) Tooling stack for eval

- Eval runner service (replay tasks + compute metrics)
- Gold dataset store (versioned)
- Packet diff viewer (before/after context packets)
- Policy simulator (ACL/tenant tests)
- Metrics dashboard (latency/cost/quality)

---

## 8) Human-in-the-loop eval

Weekly review panel:
- 20 sampled packets per use-case
- label: Useful / Missing critical / Irrelevant / Risky
- feed labels back into reranker and prompt packer strategy

---

## 9) Deliverables

- Eval dashboard with KPI tree
- Versioned gold suite + adversarial suite
- Go/no-go report per release candidate
