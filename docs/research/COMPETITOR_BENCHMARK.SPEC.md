# ONE_BRAIN_COMPETITOR_BENCHMARK

Last updated: 2026-03-04 (WAT)

## Scope
Benchmark for a B2B product idea: **"one brain for all agents"** exposed via MCP, with strong multi-tenant governance and low-latency context retrieval.

Compared systems:
- Mem0
- Letta / MemGPT
- CrewAI memory patterns
- LangGraph memory + persistence patterns
- Enterprise retrieval stacks (Pinecone, Weaviate, OpenSearch, Azure AI Search, Postgres+RLS)

---

## Facts vs Assumptions

### Facts (from docs/public sources)
- **Mem0** positions itself as a memory layer and reports benchmark gains (LOCOMO) including accuracy/latency/token improvements.
- **Letta** stores agent state/messages/tools in DB and uses editable memory blocks in context.
- **CrewAI** currently documents a unified Memory API with semantic+recency+importance scoring.
- **LangGraph** has checkpoint-based persistence (thread_id keyed) and production checkpointers (e.g., Postgres).
- **MCP** defines host/client/server roles over JSON-RPC; tools/resources/prompts are standardized server features.
- **Pinecone** recommends one namespace per tenant for multitenancy isolation.
- **Weaviate** multi-tenancy stores each tenant on separate shard; RBAC permissions can include tenant scoping.
- **OpenSearch** supports document-level security; DLS does not restrict write operations.
- **Azure AI Search** supports document-level access patterns (security filters + ACL/RBAC preview path).
- **Postgres RLS** provides centralized row-level policy enforcement for pooled multitenant models.

### Assumptions (explicit)
- Vendor benchmark numbers are directionally useful but not fully portable to your workload.
- For "one brain" enterprise deployment, governance and auditability are usually a stronger differentiator than raw retrieval quality.
- The strongest V1 will likely be **hybrid** (relational truth + vector recall), not vector-only.

---

## Architecture-Level Comparison

| System | Memory model | Governance / ACL | Event sourcing support | MCP readiness | Latency characteristics | Ops complexity |
|---|---|---|---|---|---|---|
| Mem0 | Extracted/consolidated long-term memory; search+add APIs; graph variant in research | Not a full enterprise policy system by default (needs surrounding infra) | Partial (you can log writes externally; not first-class event log product) | Indirect (can be wrapped behind MCP tools) | Claims lower p95 vs full-context in research | Medium (self-hosted + store integration choices) |
| Letta / MemGPT | Stateful agent model; memory blocks + persisted messages; archival concepts from MemGPT lineage | Basic app-level governance possible; enterprise ACL model is mostly your responsibility | Medium (persistent state exists; append-only event discipline still design choice) | Good fit (server-side tools + MCP tool concepts documented) | Good for stateful agents; latency depends on retrieval and tool chain | Medium-High |
| CrewAI memory patterns | Unified Memory API with composite scoring; shared/agent-scoped patterns | Enterprise ACL is external to core memory API | Low-Medium (can be added by architecture, not native event-sourcing framework) | Indirect (Crew apps can expose MCP layer) | Good for team workflows; depends on chosen embedding/vector backend | Medium |
| LangGraph memory/persistence | Checkpointed graph state per thread + long-term memory patterns via stores | ACL is infra-dependent (DB/service layer) | High potential (checkpoint snapshots + deterministic thread history) | Strong (LangGraph apps commonly wrapped as MCP servers/tools) | Fast thread persistence when local DB is optimized | Medium |
| Enterprise retrieval stack (Pinecone/Weaviate/OpenSearch/Azure/Postgres) | Data platform primitives (vector+keyword+metadata+ACL filters) | Strongest options here (namespace/tenant sharding, RBAC, DLS, RLS) | High if you design append-only event journal | Excellent as backend for MCP context tools | Can hit low p95 with tuned indexes/caching | Medium-High (SRE + data governance overhead) |

---

## Practical Readout by Criterion

### 1) Memory model depth
- Best out-of-box agent memory ergonomics: **Mem0, Letta, CrewAI**.
- Best durability + deterministic replay primitives: **LangGraph + DB checkpointers**.
- Best enterprise retrieval controls: **OpenSearch/Azure/Postgres/Weaviate/Pinecone**.

### 2) Governance / ACL fit for B2B
- Strongest documented controls in this set are from **enterprise data stacks**:
  - Pinecone namespaces
  - Weaviate tenant + RBAC
  - OpenSearch FGAC/DLS/FLS
  - Azure AI Search doc-level access model
  - Postgres RLS
- Agent-memory frameworks alone are not enough for strict tenant isolation without platform-layer controls.

### 3) Event sourcing compatibility
- None of the compared memory tools is a pure event-sourcing system by default.
- **LangGraph checkpoints + explicit append-only write ledger** is the cleanest path.
- Enterprise stores can support event sourcing if you enforce immutable event append + derived projections.

### 4) MCP readiness
- All can be integrated behind MCP.
- MCP maturity matters at your boundary layer, not in the backing DB.
- Best pattern: expose a small, policy-safe MCP tool surface and hide backend complexity.

### 5) Latency and ops tradeoff
- Lowest ops complexity: managed memory product (but less control).
- Best controllability at scale: custom hybrid stack (higher ops overhead).
- Likely V1 sweet spot: **managed vector + Postgres + thin memory service + MCP wrapper**.

---

## Recommendation from benchmark

For a serious B2B "one brain" V1:
1. Use **LangGraph-style checkpoint + thread semantics** (or equivalent) for deterministic session state.
2. Use **Postgres (truth/governance/provenance)** + **vector store (semantic recall)**.
3. Use **MCP server as the product contract**, not raw DB access.
4. Borrow memory extraction/scoring ideas from Mem0/CrewAI, but keep policy enforcement in your platform layer.

---

## Known unknowns
- Letta’s current public docs are in migration; some older MemGPT-specific pages redirect/404. Exact current API semantics for archival-memory internals are partially unclear.
- Cross-vendor latency numbers under identical workload are not publicly standardized.
- Enterprise SLA/support differences are not fully benchmarked here.
