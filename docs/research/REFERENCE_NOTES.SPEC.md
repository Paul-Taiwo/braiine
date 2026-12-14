# ONE_BRAIN_REFERENCE_NOTES

Last updated: 2026-03-04 (WAT)

## How to read this file
- **Fact notes** = directly supported by cited source text.
- **Assumption notes** = interpretation/hypothesis for architecture planning.
- If uncertain, marked **Unknown**.

---

## A) Core protocols and frameworks

### 1) Model Context Protocol (MCP)
- URL: https://modelcontextprotocol.io/specification/2025-06-18
- URL: https://modelcontextprotocol.io/specification/2025-06-18/basic
- URL: https://modelcontextprotocol.io/specification/2025-06-18/server/tools
- Checked: 2026-03-04
- Fact notes:
  - MCP standardizes host/client/server interaction over JSON-RPC 2.0.
  - Server features include tools/resources/prompts.
  - Tool safety guidance recommends human-in-the-loop control.
- Assumption notes:
  - MCP is mature enough to be the external contract for a memory platform V1.

### 2) Mem0
- URL: https://github.com/mem0ai/mem0
- URL: https://mem0.ai/research
- URL: https://arxiv.org/abs/2504.19413
- Checked: 2026-03-04
- Fact notes:
  - Mem0 describes itself as a universal memory layer.
  - Public claims include LOCOMO improvements: +26% (judge metric), lower p95 latency, token savings vs baselines/full-context.
  - Paper describes extraction/consolidation/retrieval memory architecture; includes graph variant.
- Assumption notes:
  - Public benchmark claims are informative but may not transfer directly to enterprise production workloads.

### 3) Letta / MemGPT lineage
- URL: https://docs.letta.com/guides/agents/memory/
- URL: https://docs.letta.com/guides/get-started/intro
- URL: https://github.com/letta-ai/letta
- Checked: 2026-03-04
- Fact notes:
  - Letta docs describe stateful agents with persisted messages/tool activity and editable memory blocks.
  - Memory blocks can be attached/detached and shared across agents.
  - Letta distinguishes server-side tools and MCP tools.
- Assumption notes:
  - Letta is suitable as an agent runtime adapter, but strict enterprise ACL/event models still need platform-layer design.
- Unknown:
  - Some older paths (archival/memory management) redirected or returned 404 during this research pass; exact current page-level API semantics need re-check in latest docs structure.

### 4) CrewAI memory patterns
- URL: https://docs.crewai.com/en/concepts/memory
- Checked: 2026-03-04
- Fact notes:
  - CrewAI documents a unified Memory class replacing separate short/long/entity/external memory classes.
  - Ranking combines semantic similarity, recency, and importance.
  - Memory can be shared at crew level or scoped for agents.
- Assumption notes:
  - Great orchestration ergonomics, but enterprise governance/ACL is mainly external.

### 5) LangGraph persistence/memory
- URL: https://docs.langchain.com/oss/python/langgraph/add-memory
- URL: https://docs.langchain.com/oss/python/langgraph/persistence
- Checked: 2026-03-04
- Fact notes:
  - LangGraph supports short-term thread memory via checkpointers.
  - Production checkpointers (e.g., Postgres) are documented.
  - Checkpointing enables memory, time-travel, fault tolerance, and HITL patterns.
- Assumption notes:
  - Checkpoint primitives map well to event-sourcing-friendly architecture when combined with append-only write logs.

---

## B) Enterprise retrieval / governance sources

### 1) Pinecone multitenancy
- URL: https://docs.pinecone.io/guides/index-data/implement-multitenancy
- Checked: 2026-03-04
- Fact notes:
  - One namespace per tenant is documented approach.
  - Namespace scale guidance is documented (plan-dependent + support path for larger).

### 2) Weaviate multitenancy + RBAC
- URL: https://docs.weaviate.io/weaviate/manage-collections/multi-tenancy
- URL: https://docs.weaviate.io/weaviate/configuration/rbac/manage-roles
- Checked: 2026-03-04
- Fact notes:
  - Multi-tenancy isolates tenant data, with tenant-level operations.
  - RBAC supports scoped permissions including tenant/resource patterns.

### 3) OpenSearch FGAC/DLS
- URL: https://docs.aws.amazon.com/opensearch-service/latest/developerguide/fgac.html
- URL: https://docs.opensearch.org/latest/security/access-control/document-level-security/
- Checked: 2026-03-04
- Fact notes:
  - OpenSearch FGAC supports index/document/field-level controls.
  - DLS governs read visibility; writes are governed by index/action permissions.

### 4) Azure AI Search doc-level access
- URL: https://learn.microsoft.com/en-us/azure/search/search-document-level-access-overview
- URL: https://learn.microsoft.com/en-us/azure/search/search-security-trimming-for-azure-search
- Checked: 2026-03-04
- Fact notes:
  - Security-filter pattern and ACL/RBAC-based patterns are documented (with some preview features).

### 5) Postgres RLS for multitenancy
- URL: https://aws.amazon.com/blogs/database/multi-tenant-data-isolation-with-postgresql-row-level-security/
- Checked: 2026-03-04
- Fact notes:
  - RLS centralizes row-level policy enforcement in pooled multitenant models.
- Assumption notes:
  - Postgres+RLS remains a strong canonical store option for policy-sensitive memory facts.

---

## C) Derived architecture conclusions (assumptions)

1. Best V1 balance is **hybrid**: relational truth + vector recall + MCP boundary.
2. Agent frameworks are useful adapters, but B2B trust depends on platform governance controls.
3. Event-sourcing discipline should be explicit (append-only events + projections), not implicit.

---

## D) Gaps to close in next pass
- Gather head-to-head latency/cost data under identical workload harness.
- Verify latest Letta docs pathing for archival/context hierarchy internals.
- Validate operational runbooks with chaos tests for connector retries and stale-memory waves.
