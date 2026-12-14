# DATA_MODEL.SPEC

Last updated: 2026-03-05 (WAT)

## Storage strategy
- Canonical store: Postgres (truth, ACL, provenance, policy)
- Semantic store: Vector index (chunked memory embeddings)

## Core relational tables

### tenants
- id, name, plan, created_at

### principals
- id, tenant_id, type(user|agent|service), role, status

### memory_events (append-only)
- id, tenant_id, event_type, actor_id, source_type, source_ref, payload_json, idempotency_key, created_at

### facts
- id, tenant_id, key, value_json, confidence, source_ref, valid_from, valid_until, stale_at, supersedes_fact_id, created_at, updated_at

### decisions
- id, tenant_id, title, rationale, owner_id, status, source_ref, created_at

### tasks
- id, tenant_id, title, assignee_id, status, due_at, source_ref, created_at, updated_at

### entities
- id, tenant_id, entity_type(person|org|project|ticket), name, attrs_json

### acl_rules
- id, tenant_id, resource_type, resource_id, subject_type, subject_id, effect(allow|deny), conditions_json

### packet_traces
- id, tenant_id, packet_id, actor_id, input_json, retrieval_trace_json, policy_trace_json, output_meta_json, created_at

## Vector records (linked)
- vector_id, tenant_id, source_table, source_id, chunk_text, embedding, metadata_json

## Constraints
- tenant_id required on all tenant-scoped tables
- idempotency_key unique per tenant in memory_events
- no hard deletes for core audit tables in V1

## Derived projections
- current_fact_view (latest valid facts)
- conflict_fact_view (active contradictions)
- stale_fact_view (expired/stale candidates)

## Notes
- Event log is source of truth for replay/rebuild.
- Relational facts/decisions/tasks are projection-friendly read models.
