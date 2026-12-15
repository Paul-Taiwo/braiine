CREATE OR REPLACE FUNCTION one_brain_decision_revision_before() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT COALESCE(MAX(revision), 0) + 1 INTO NEW.revision
    FROM decision_revisions
    WHERE tenant_id = NEW.tenant_id AND decision_id = NEW.id;
    RETURN NEW;
  END IF;

  IF ROW(NEW.title, NEW.rationale, NEW.owner_id, NEW.status,
         NEW.archived_from_status, NEW.source_ref, NEW.project_id,
         NEW.stored_by, NEW.session_ref, NEW.scope_type, NEW.scope_id)
     IS NOT DISTINCT FROM
     ROW(OLD.title, OLD.rationale, OLD.owner_id, OLD.status,
         OLD.archived_from_status, OLD.source_ref, OLD.project_id,
         OLD.stored_by, OLD.session_ref, OLD.scope_type, OLD.scope_id) THEN
    NEW.revision := OLD.revision;
  ELSE
    NEW.revision := OLD.revision + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION one_brain_fact_revision_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_seq INTEGER;
BEGIN
  SELECT COALESCE(MAX(capture_seq), 0) + 1 INTO next_seq
  FROM fact_revisions WHERE tenant_id = OLD.tenant_id AND fact_id = OLD.id;
  INSERT INTO fact_revisions (
    tenant_id, fact_id, capture_seq, key, value_json, confidence,
    source_ref, category, memory_tier, project_id, valid_from, valid_until,
    stale_at, supersedes_fact_id, linked_fact_id, link_kind, stored_by,
    session_ref, scope_type, scope_id, agent_id, captured_at, capture_kind
  ) VALUES (
    OLD.tenant_id, OLD.id, next_seq, OLD.key, OLD.value_json, OLD.confidence,
    OLD.source_ref, OLD.category, OLD.memory_tier, OLD.project_id,
    OLD.valid_from, OLD.valid_until, OLD.stale_at, OLD.supersedes_fact_id,
    OLD.linked_fact_id, OLD.link_kind, OLD.stored_by, OLD.session_ref,
    OLD.scope_type, OLD.scope_id, OLD.agent_id, clock_timestamp(), 'delete'
  );
  RETURN OLD;
END;
$$;

CREATE FUNCTION one_brain_decision_revision_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO decision_revisions (
    tenant_id, decision_id, revision, title, rationale, owner_id, status,
    archived_from_status, source_ref, project_id, stored_by, session_ref,
    scope_type, scope_id, captured_at, capture_kind
  ) VALUES (
    OLD.tenant_id, OLD.id, OLD.revision + 1, OLD.title, OLD.rationale,
    OLD.owner_id, OLD.status, OLD.archived_from_status, OLD.source_ref,
    OLD.project_id, OLD.stored_by, OLD.session_ref, OLD.scope_type,
    OLD.scope_id, clock_timestamp(), 'delete'
  );
  RETURN OLD;
END;
$$;

CREATE FUNCTION one_brain_task_revision_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_seq INTEGER;
BEGIN
  SELECT COALESCE(MAX(capture_seq), 0) + 1 INTO next_seq
  FROM task_revisions WHERE tenant_id = OLD.tenant_id AND task_id = OLD.id;
  INSERT INTO task_revisions (
    tenant_id, task_id, capture_seq, task_revision, title, assignee_id,
    status, archived_from_status, due_at, source_ref, project_id,
    stored_by, session_ref, scope_type, scope_id, captured_at, capture_kind
  ) VALUES (
    OLD.tenant_id, OLD.id, next_seq, OLD.revision + 1, OLD.title,
    OLD.assignee_id, OLD.status, OLD.archived_from_status, OLD.due_at,
    OLD.source_ref, OLD.project_id, OLD.stored_by, OLD.session_ref,
    OLD.scope_type, OLD.scope_id, clock_timestamp(), 'delete'
  );
  RETURN OLD;
END;
$$;

CREATE FUNCTION one_brain_convention_revision_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE row_value conventions%ROWTYPE;
DECLARE next_seq INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(
    NEW.scope_type, NEW.scope_id, NEW.project_id, NEW.workflow_id,
    NEW.entity_id, NEW.category, NEW.key, NEW.value, NEW.source, NEW.archived_at
  ) IS NOT DISTINCT FROM ROW(
    OLD.scope_type, OLD.scope_id, OLD.project_id, OLD.workflow_id,
    OLD.entity_id, OLD.category, OLD.key, OLD.value, OLD.source, OLD.archived_at
  ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    row_value := OLD;
  ELSE
    row_value := NEW;
  END IF;
  SELECT COALESCE(MAX(capture_seq), 0) + 1 INTO next_seq
  FROM convention_revisions
  WHERE tenant_id = row_value.tenant_id AND convention_id = row_value.id;
  INSERT INTO convention_revisions (
    tenant_id, convention_id, capture_seq, scope_type, scope_id, project_id,
    workflow_id, entity_id, category, key, value, source, archived_at,
    updated_at, captured_at, capture_kind
  ) VALUES (
    row_value.tenant_id, row_value.id, next_seq, row_value.scope_type,
    row_value.scope_id, row_value.project_id, row_value.workflow_id,
    row_value.entity_id, row_value.category, row_value.key, row_value.value,
    row_value.source, row_value.archived_at, row_value.updated_at,
    clock_timestamp(), CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'write' END
  );
  RETURN row_value;
END;
$$;

CREATE TRIGGER facts_revision_after_delete
AFTER DELETE ON facts FOR EACH ROW
EXECUTE FUNCTION one_brain_fact_revision_delete();

CREATE TRIGGER decisions_revision_after_delete
AFTER DELETE ON decisions FOR EACH ROW
EXECUTE FUNCTION one_brain_decision_revision_delete();

CREATE TRIGGER tasks_revision_after_delete
AFTER DELETE ON tasks FOR EACH ROW
EXECUTE FUNCTION one_brain_task_revision_delete();

CREATE TRIGGER conventions_revision_after_write
AFTER INSERT OR UPDATE OR DELETE ON conventions FOR EACH ROW
EXECUTE FUNCTION one_brain_convention_revision_write();

INSERT INTO convention_revisions (
  tenant_id, convention_id, capture_seq, scope_type, scope_id, project_id,
  workflow_id, entity_id, category, key, value, source, archived_at,
  updated_at, captured_at, capture_kind
)
SELECT c.tenant_id, c.id, 1, c.scope_type, c.scope_id, c.project_id,
  c.workflow_id, c.entity_id, c.category, c.key, c.value, c.source,
  c.archived_at, c.updated_at, CURRENT_TIMESTAMP, 'baseline'
FROM conventions c
WHERE NOT EXISTS (
  SELECT 1 FROM convention_revisions r
  WHERE r.tenant_id = c.tenant_id AND r.convention_id = c.id
);
