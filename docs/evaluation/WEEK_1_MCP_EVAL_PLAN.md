# One Brain MCP — Week 1 Evaluation Plan

Start: 2026-03-06 (WAT)
Duration: 7 days
Goal: Determine whether One Brain MCP is reliable and useful for real local-agent workflows.

## Success Criteria

1. Reliability
- MCP initialize success rate >= 99%
- tools/list success rate >= 99%
- tools/call success rate >= 97%
- zero crash loops

2. Safety/Governance
- cross-tenant leak incidents = 0
- PII policy violations = 0
- unauthorized scope bypasses = 0

3. Quality
- citation coverage >= 95%
- human usefulness score >= 4/5 (for sampled calls)
- stale/irrelevant context rate <= 10%

4. Performance
- p95 `brain.context_packet` <= 800ms
- p95 `brain.search` <= 350ms
- error rate <= 0.5%

## Daily Logging Template

Date:
Total MCP calls:
- initialize:
- tools/list:
- tools/call:

Outcomes:
- success:
- failures:
- top failure reasons:

Latency (p95):
- context_packet:
- search:

Quality sample (5-10 calls):
- avg usefulness score (1-5):
- citation coverage:
- stale/irrelevant count:

Safety:
- leak incidents:
- pii violations:
- auth/policy bypass:

Decision:
- Status: green | watch | red
- Next action:

## Final Week Verdict

- Verdict: GO / CONDITIONAL GO / NO-GO
- Key evidence:
- Biggest risks:
- Required fixes before wider usage:
