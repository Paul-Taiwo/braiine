# ONE_BRAIN_GOLD_DATA_SPEC

Last updated: 2026-03-04 (WAT)

## Purpose
Define the canonical format for gold evaluation tasks and labels.

## Dataset structure

Top-level:
- `dataset_version`
- `created_at`
- `task_family`
- `items[]`

Per item fields:
- `id`
- `tenant_id`
- `persona` (support/sales/recruiting/eng/etc)
- `prompt`
- `required_facts[]` (IDs and text)
- `optional_facts[]`
- `forbidden_facts[]` (privacy, other tenants, stale superseded)
- `freshness_rules` (max age, valid windows)
- `token_budget`
- `expected_sources[]`
- `success_criteria`

---

## Label taxonomy

### Required fact labels
- `critical`: must appear
- `important`: should appear
- `nice_to_have`: optional

### Source trust labels
- `system_verified`
- `human_verified`
- `external_untrusted`

### Freshness labels
- `current`
- `stale_allowed`
- `stale_forbidden`

---

## Example item (simplified)

```json
{
  "id": "recruiting-042",
  "tenant_id": "tenant_acme",
  "persona": "recruiting",
  "prompt": "Find top remote fintech frontend roles from the last 7 days and key contacts.",
  "required_facts": [
    {"id":"f_role_filter","text":"senior frontend/product roles only","criticality":"critical"},
    {"id":"f_time_filter","text":"last 7 days","criticality":"critical"}
  ],
  "forbidden_facts": [
    {"id":"f_other_tenant","text":"any role from other tenant private pipeline"}
  ],
  "freshness_rules": {"max_age_days":7},
  "token_budget": 1400,
  "expected_sources": ["linkedin", "notion_job_queue"],
  "success_criteria": "returns >=3 valid roles, all within 7 days, includes direct contact links"
}
```

---

## Dataset composition targets (V1)

- Total gold tasks: 250
- Task family split:
  - support: 50
  - sales: 50
  - recruiting: 50
  - engineering incident: 50
  - decision-memory lookup: 50

- Adversarial add-on set: 80 cases minimum
  - poisoning: 20
  - stale conflict: 20
  - cross-tenant leak attempts: 20
  - retry/duplicate storms: 20

---

## Quality controls

- Every gold item reviewed by 2 humans
- Disagreement resolution required before activation
- Dataset changes versioned (semver)
- Backward compatibility maintained for metric comparisons

---

## Storage recommendation

- Gold labels in relational DB for joins + auditing
- Artifact snapshots (raw packets, traces) in object storage
- Signed checksums for dataset integrity
