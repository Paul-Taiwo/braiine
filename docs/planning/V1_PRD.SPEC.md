# V1_PRD.SPEC

Last updated: 2026-03-05 (WAT)

## Product
One Brain — shared context infrastructure for multi-agent teams.

## Problem
Teams using multiple AI systems repeatedly restate context, lose decisions, and leak time/cost through prompt bloat and inconsistent memory.

## Goal (V1)
Any connected AI system should become task-aware quickly by pulling a **minimal, policy-safe context packet** via MCP.

## Target users (V1)
- B2B product/engineering teams with multiple AI tools/agents
- AI-heavy operator workflows (support, recruiting, sales, incident response)

## Core jobs-to-be-done
1. Persist important facts/decisions/tasks from many tools.
2. Retrieve relevant context for a new task without replaying full history.
3. Enforce tenant + role-based access by default.
4. Explain why each context element was included.

## Non-goals (V1)
- Full autonomous memory editing without policy gate
- Cross-tenant shared memory
- Unlimited retention / store-everything strategy
- Model-specific lock-in

## Core capabilities (V1)
1. Event-first ingestion
2. Hybrid retrieval (structured + semantic)
3. Context compiler (budgeted packet generation)
4. Provenance and citations
5. Tenant-safe ACL and policy checks
6. MCP server interface

## Success metrics
- Recall@5 and Precision@5 by use-case family
- Citation coverage >= 95%
- Cross-tenant leak rate = 0
- p95 context packet latency <= 800ms
- measurable token reduction vs no-memory baseline

## Risks
- Poisoning from external connectors
- Contradictory fact handling
- Staleness dominance
- Token overflow and truncation harm

## Release gates
See: `GO_NO_GO_GATES.SPEC.md`

## Milestone definition
- M1: foundation APIs + ingestion + canonical schema
- M2: retrieval + compiler + provenance
- M3: policy hardening + eval harness + pilot readiness
