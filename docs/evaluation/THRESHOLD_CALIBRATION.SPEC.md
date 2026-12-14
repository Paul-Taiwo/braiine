# THRESHOLD_CALIBRATION.SPEC

Last updated: 2026-03-05 (WAT)

## Purpose
Set defensible metric thresholds per use-case instead of one global number.

## Calibration method
1. Build pilot gold set (minimum 50 tasks per use-case family).
2. Run 4 baselines:
   - no memory
   - vector-only
   - hybrid (no rerank)
   - hybrid + rerank + policy compiler (target)
3. Compute distributions (p50/p75/p95) for key metrics.
4. Set threshold = max(
   - baseline + required uplift,
   - p25 of target model in pilot
)
5. Re-calibrate monthly or after major retrieval/compiler changes.

---

## Use-case families and initial threshold bands

### 1) Support case resolution
- Recall@5: >= 0.88
- Precision@5: >= 0.78
- Citation coverage: >= 96%
- Stale-hit rate: <= 2%
- p95 context_packet: <= 700ms

### 2) Sales/BD follow-up
- Recall@5: >= 0.84
- Precision@5: >= 0.74
- Citation coverage: >= 94%
- Stale-hit rate: <= 3%
- p95 context_packet: <= 800ms

### 3) Recruiting pipeline
- Recall@5: >= 0.86
- Precision@5: >= 0.76
- Contact completeness (contact link exists): >= 95%
- Time-window accuracy (e.g., last 7 days): >= 97%
- p95 context_packet: <= 800ms

### 4) Engineering incident lookup
- Recall@5: >= 0.90
- Precision@5: >= 0.80
- Conflict surfacing: >= 98%
- Citation coverage: >= 97%
- p95 context_packet: <= 650ms

### 5) Decision-memory lookup
- Recall@5: >= 0.89
- Precision@5: >= 0.79
- Provenance completeness: >= 98%
- Contradiction suppression errors: 0
- p95 context_packet: <= 750ms

---

## Hard global gates (non-negotiable)
- Cross-tenant leak rate: 0
- PII violation rate: 0
- ACL bypass success: 0
- Replay consistency: >= 99.9%

---

## Cost calibration
Track and threshold by use-case:
- Cost per successful packet (USD)
- Tokens per successful packet
- Retrieval calls per packet

Initial cost guardrail:
- No release if median cost/packet increases > 25% without measurable quality gain (>2% composite score).

---

## Recalibration triggers
- New connector added
- New reranker/prompt-packer strategy
- Major schema/policy changes
- p95 latency regression > 15%
