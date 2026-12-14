# ONE_BRAIN_RISKS_AND_MITIGATIONS

Last updated: 2026-03-04 (WAT)

## Purpose
Concrete risk register for "one brain for all agents" architecture.

---

## Facts vs Assumptions

### Facts
- MCP security guidance emphasizes explicit user control/consent and careful tool safety.
- OpenSearch DLS controls reads but not writes.
- Multi-tenant isolation can be enforced at platform level via namespaces/shards/RLS depending on backend.

### Assumptions
- Most incidents in V1 will come from data quality/governance errors, not model failures alone.
- A strong audit/provenance model is the fastest way to recover trust after errors.

---

## Edge-case Risk Matrix (required cases)

| Edge case | Failure mode | Likelihood | Impact | Mitigations (V1) | Detection |
|---|---|---:|---:|---|---|
| Memory poisoning | Malicious or wrong content gets stored as trusted memory | Medium | High | Source trust tiers, quarantine queue, write-time classifiers, human-approval for high-impact facts | Poisoning alerts, source anomaly reports |
| Stale memory | Old facts keep outranking newer truth | High | High | Validity windows, freshness decay, scheduled revalidation, explicit `stale_at` field | Staleness score dashboard, stale-hit counter |
| Contradictory facts | Multiple conflicting facts returned without resolution | High | High | Fact versioning, confidence + provenance, conflict sets, resolver policy (latest trusted source wins or dual-present) | Conflict-rate SLI, unresolved-conflict queue |
| Tenant bleed | Data from tenant A appears to tenant B | Low-Med | Critical | Tenant ID mandatory in all tables/indexes, RLS/namespace enforcement, post-retrieval ACL filter, red-team tests | Canary queries, cross-tenant leak tests |
| Token overflow | Context packet exceeds budget and drops critical info | High | Medium-High | Budget-aware compiler, section quotas (facts/decisions/tasks), hard truncation with reason codes | Truncation metrics, missing-citation checks |
| Connector retries/duplicates | Same event ingested multiple times or out of order | High | Medium | Idempotency keys, exactly-once semantics where possible, replay-safe upserts, monotonic sequence checks | Duplicate rate, replay lag metrics |

---

## Additional risks

### 1) Write/read policy mismatch
- **Risk:** write allowed but read denied (or opposite) creates hidden corruption.
- **Mitigation:** policy simulation tests on every schema change; policy-as-code with unit tests.

### 2) Over-reliance on embeddings
- **Risk:** semantically similar but wrong facts outrank precise structured truths.
- **Mitigation:** hybrid retrieval with hard filters first, vector recall second, rerank by provenance and recency.

### 3) Silent degradation under load
- **Risk:** p95/p99 latency spikes, causing agents to skip memory path.
- **Mitigation:** graceful degradation tiers (cached summary > structured facts > vector fallback), circuit breakers.

### 4) Audit gaps
- **Risk:** cannot explain why a context packet included/excluded certain facts.
- **Mitigation:** packet trace with retrieval decisions, scores, ACL decisions, and truncation reasons.

---

## Minimum control set for V1 go-live

1. **Provenance everywhere** (source, timestamp, actor, confidence).
2. **Tenant-safe by construction** (query cannot run without tenant context).
3. **Conflict-aware retrieval** (never hide contradictory high-confidence facts silently).
4. **Budget-aware compiler** (deterministic packing strategy).
5. **Replay-safe ingestion** (idempotent event writes + dead-letter queue).
6. **Operational SLOs**
   - context packet p95 latency target
   - retrieval error rate target
   - cross-tenant leakage = zero tolerance

---

## Incident playbook (short)

- **Leak suspicion:** freeze affected tenant routes -> run scoped audit query -> rotate credentials/tokens -> notify stakeholders with timeline.
- **Poisoning suspicion:** quarantine source class -> re-score impacted facts -> regenerate affected context packets.
- **Staleness wave:** trigger revalidation job -> temporarily upweight recency and trusted-system records.
- **Duplicate storm:** enable strict idempotency mode -> pause problematic connector -> replay from last clean offset.

---

## Unknowns to validate next
- Real-world poisoning false-positive/false-negative rates for chosen detector.
- True p95 under production-like concurrent agent workloads.
- Cost curve for hybrid retrieval at target tenant and memory volume.
