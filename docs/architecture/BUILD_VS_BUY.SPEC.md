# ONE_BRAIN_BUILD_VS_BUY

Last updated: 2026-03-04 (WAT)

## Decision question
Should we build our own "one brain for all agents" platform, or buy/compose from existing memory products?

---

## Facts vs Assumptions

### Facts
- Mem0, Letta, CrewAI, and LangGraph all provide useful memory abstractions.
- Enterprise-grade tenant isolation and doc-level controls are better documented in retrieval/data platforms than in agent-framework memory modules.
- MCP gives a stable interoperability boundary (tools/resources/prompts over JSON-RPC).

### Assumptions
- Core buyer pain is **governed shared context across many agents**, not just memory retrieval quality.
- Owning governance + policy engine is strategically important for B2B trust and expansion.

---

## Option A — Buy mostly (Mem0/Letta-centric)

### What you get fast
- Quicker prototype and internal demo velocity.
- Lower initial implementation effort.
- Prebuilt memory extraction/recall behaviors.

### What you give up
- Deep control over ACL semantics and event/audit model.
- Potential product differentiation if competitors use same vendor primitives.
- Harder custom reliability logic for edge cases (poisoning/staleness/conflict repair).

### Best use
- 0→1 validation, pilot design partners, fast UX iteration.

---

## Option B — Build mostly (custom memory service + custom storage)

### What you get
- Full control over data model, governance, observability, and compliance posture.
- Strong differentiation via context compiler + trust controls.
- Clean event-sourcing and replay model tailored to your domain.

### Cost/risk
- Longer time-to-market.
- Requires stronger infra/data engineering.
- On-call/operational burden rises quickly.

### Best use
- After core use-case fit is validated and you need enterprise-grade controls.

---

## Option C — Hybrid (recommended)

### Pattern
- Build the **brain API + governance + context compiler** yourself.
- Compose infra from proven components:
  - Postgres (+RLS) for canonical facts/provenance/policies
  - Vector DB for semantic recall
  - Optional framework adapters (LangGraph/CrewAI/Letta/Mem0)
- Expose everything through **MCP tools**.

### Why this is strongest V1
- Fast enough to ship.
- Controlled enough for enterprise trust.
- Keeps swap-ability of internals while preserving external contract.

---

## Recommendation: Strongest V1 Architecture

### V1 architecture (explicit)
1. **Write path (event-first)**
   - Ingest interaction/tool outcomes as immutable events.
   - Derive normalized facts + embeddings asynchronously.
2. **Dual storage**
   - **Relational store**: entities, facts, provenance, ACL, validity windows, confidence.
   - **Vector store**: semantic chunks/memory snippets linked back to fact IDs.
3. **Context compiler service**
   - Input: actor, task, tenant, budget tokens.
   - Output: ranked context packet with citations, confidence, and truncation reason.
4. **MCP boundary**
   - Tools: `brain.context_packet`, `brain.search`, `brain.upsert_fact`, `brain.timeline`, `brain.feedback`.
5. **Governance and safety controls**
   - Tenant scoping first-class key.
   - ACL checks at query + result post-filter stage.
   - Poisoning/staleness/conflict detectors.

---

## Explicit V1 non-goals
- No full autonomous self-editing memory without policy gate.
- No cross-tenant collaborative memory sharing in V1.
- No "store everything forever" promise (TTL + retention classes required).
- No attempt to solve every retrieval strategy (start with deterministic + semantic hybrid only).
- No dependency on one model provider.

---

## Build-vs-buy scorecard (practical)

| Dimension | Buy mostly | Build mostly | Hybrid (recommended) |
|---|---:|---:|---:|
| Time to first pilot | 9/10 | 4/10 | 8/10 |
| Enterprise governance fit | 5/10 | 9/10 | 8/10 |
| Vendor lock-in risk | 3/10 | 8/10 | 7/10 |
| Differentiation potential | 4/10 | 9/10 | 8/10 |
| Ops burden | 8/10 (low burden) | 3/10 (high burden) | 6/10 |
| Long-term margin/control | 4/10 | 9/10 | 8/10 |

(Scoring above is judgment-based, not a measured benchmark.)

---

## Execution advice in plain terms
- **Month 1–2:** hybrid with managed infra to get paid design partners.
- **Month 3–4:** harden ACL/provenance/conflict handling; add SLO dashboards.
- **Month 5+:** selectively internalize components where cost/control pressure is real.
