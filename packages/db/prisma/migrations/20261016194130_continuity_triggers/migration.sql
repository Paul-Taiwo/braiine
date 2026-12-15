CREATE OR REPLACE FUNCTION one_brain_decision_revision_before() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1;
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

CREATE OR REPLACE FUNCTION one_brain_decision_revision_after() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.revision = OLD.revision THEN
    RETURN NULL;
  END IF;

  INSERT INTO decision_revisions (
    tenant_id, decision_id, revision, title, rationale, owner_id, status,
    archived_from_status, source_ref, project_id, stored_by, session_ref,
    scope_type, scope_id, captured_at, capture_kind
  ) VALUES (
    NEW.tenant_id, NEW.id, NEW.revision, NEW.title, NEW.rationale,
    NEW.owner_id, NEW.status, NEW.archived_from_status, NEW.source_ref,
    NEW.project_id, NEW.stored_by, NEW.session_ref, NEW.scope_type,
    NEW.scope_id, clock_timestamp(), 'write'
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION one_brain_task_revision_after() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_seq INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW.revision, NEW.title, NEW.assignee_id, NEW.status,
      NEW.archived_from_status, NEW.due_at, NEW.source_ref, NEW.project_id,
      NEW.stored_by, NEW.session_ref, NEW.scope_type, NEW.scope_id)
    IS NOT DISTINCT FROM ROW(OLD.revision, OLD.title, OLD.assignee_id, OLD.status,
      OLD.archived_from_status, OLD.due_at, OLD.source_ref, OLD.project_id,
      OLD.stored_by, OLD.session_ref, OLD.scope_type, OLD.scope_id) THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(MAX(capture_seq), 0) + 1 INTO next_seq
  FROM task_revisions WHERE tenant_id = NEW.tenant_id AND task_id = NEW.id;
  INSERT INTO task_revisions (
    tenant_id, task_id, capture_seq, task_revision, title, assignee_id,
    status, archived_from_status, due_at, source_ref, project_id,
    stored_by, session_ref, scope_type, scope_id, captured_at, capture_kind
  ) VALUES (
    NEW.tenant_id, NEW.id, next_seq, NEW.revision, NEW.title, NEW.assignee_id,
    NEW.status, NEW.archived_from_status, NEW.due_at, NEW.source_ref,
    NEW.project_id, NEW.stored_by, NEW.session_ref, NEW.scope_type,
    NEW.scope_id, clock_timestamp(), 'write'
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION one_brain_fact_revision_after() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_seq INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW.key, NEW.value_json, NEW.confidence,
      NEW.source_ref, NEW.category, NEW.memory_tier, NEW.project_id,
      NEW.valid_from, NEW.valid_until, NEW.stale_at, NEW.supersedes_fact_id,
      NEW.linked_fact_id, NEW.link_kind, NEW.stored_by, NEW.session_ref,
      NEW.scope_type, NEW.scope_id, NEW.agent_id)
    IS NOT DISTINCT FROM ROW(OLD.key, OLD.value_json, OLD.confidence,
      OLD.source_ref, OLD.category, OLD.memory_tier, OLD.project_id,
      OLD.valid_from, OLD.valid_until, OLD.stale_at, OLD.supersedes_fact_id,
      OLD.linked_fact_id, OLD.link_kind, OLD.stored_by, OLD.session_ref,
      OLD.scope_type, OLD.scope_id, OLD.agent_id) THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(MAX(capture_seq), 0) + 1 INTO next_seq
  FROM fact_revisions WHERE tenant_id = NEW.tenant_id AND fact_id = NEW.id;
  INSERT INTO fact_revisions (
    tenant_id, fact_id, capture_seq, key, value_json, confidence,
    source_ref, category, memory_tier, project_id, valid_from, valid_until,
    stale_at, supersedes_fact_id, linked_fact_id, link_kind, stored_by,
    session_ref, scope_type, scope_id, agent_id, captured_at, capture_kind
  ) VALUES (
    NEW.tenant_id, NEW.id, next_seq, NEW.key, NEW.value_json, NEW.confidence,
    NEW.source_ref, NEW.category, NEW.memory_tier, NEW.project_id,
    NEW.valid_from, NEW.valid_until, NEW.stale_at, NEW.supersedes_fact_id,
    NEW.linked_fact_id, NEW.link_kind, NEW.stored_by, NEW.session_ref,
    NEW.scope_type, NEW.scope_id, NEW.agent_id, clock_timestamp(), 'write'
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION one_brain_working_state_revision_after() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.version IS DISTINCT FROM OLD.version THEN
    INSERT INTO working_state_revisions (
      tenant_id, scope_type, scope_id, state_key, version, source_event_id
    ) VALUES (
      NEW.tenant_id, NEW.scope_type, NEW.scope_id, NEW.state_key,
      NEW.version, NEW.source_event_id
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION one_brain_event_resource_before() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.resource_type := NULL;
  NEW.resource_id := NULL;

  IF NEW.source_ref ~ '^(fact|decision|task|convention)://' THEN
    NEW.resource_type := split_part(NEW.source_ref, '://', 1);
    NEW.resource_id := substring(NEW.source_ref FROM char_length(NEW.resource_type) + 4);
  ELSE
    NEW.resource_type := CASE
      WHEN NEW.event_type = 'fact' OR NEW.event_type LIKE 'fact.%'
        OR NEW.event_type LIKE 'knowledge.fact_%'
        OR NEW.event_type IN ('auto.brain_upsert_fact', 'auto.upsert_fact')
        THEN 'fact'
      WHEN NEW.event_type = 'decision' OR NEW.event_type LIKE 'decision.%'
        OR NEW.event_type LIKE 'knowledge.decision_%'
        OR NEW.event_type IN ('auto.brain_record_decision', 'auto.record_decision')
        THEN 'decision'
      WHEN NEW.event_type = 'task' OR NEW.event_type LIKE 'task.%'
        OR NEW.event_type LIKE 'knowledge.task_%'
        OR NEW.event_type IN ('auto.brain_record_task', 'auto.record_task')
        THEN 'task'
      WHEN NEW.event_type = 'convention' OR NEW.event_type LIKE 'convention.%'
        OR NEW.event_type LIKE 'knowledge.convention_%'
        THEN 'convention'
      ELSE NULL
    END;
    IF NEW.resource_type IS NOT NULL THEN
      NEW.resource_id := NEW.payload_json->>'id';
    END IF;
  END IF;

  IF NEW.resource_id IS NULL OR NEW.resource_id = '' THEN
    NEW.resource_type := NULL;
    NEW.resource_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS decisions_revision_before_write ON decisions;
CREATE TRIGGER decisions_revision_before_write BEFORE INSERT OR UPDATE ON decisions
  FOR EACH ROW EXECUTE FUNCTION one_brain_decision_revision_before();

DROP TRIGGER IF EXISTS decisions_revision_after_write ON decisions;
CREATE TRIGGER decisions_revision_after_write AFTER INSERT OR UPDATE ON decisions
  FOR EACH ROW EXECUTE FUNCTION one_brain_decision_revision_after();

DROP TRIGGER IF EXISTS tasks_revision_after_write ON tasks;
CREATE TRIGGER tasks_revision_after_write AFTER INSERT OR UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION one_brain_task_revision_after();

DROP TRIGGER IF EXISTS facts_revision_after_write ON facts;
CREATE TRIGGER facts_revision_after_write AFTER INSERT OR UPDATE ON facts
  FOR EACH ROW EXECUTE FUNCTION one_brain_fact_revision_after();

DROP TRIGGER IF EXISTS working_state_revision_after_write ON working_state;
CREATE TRIGGER working_state_revision_after_write AFTER INSERT OR UPDATE ON working_state
  FOR EACH ROW EXECUTE FUNCTION one_brain_working_state_revision_after();

DROP TRIGGER IF EXISTS event_resource_before_write ON event_log;
CREATE TRIGGER event_resource_before_write
  BEFORE INSERT OR UPDATE OF event_type, source_ref, payload_json ON event_log
  FOR EACH ROW EXECUTE FUNCTION one_brain_event_resource_before();

INSERT INTO decision_revisions (
  tenant_id, decision_id, revision, title, rationale, owner_id, status,
  archived_from_status, source_ref, project_id, stored_by, session_ref,
  scope_type, scope_id, captured_at, capture_kind
)
SELECT tenant_id, id, revision, title, rationale, owner_id, status,
       archived_from_status, source_ref, project_id, stored_by, session_ref,
       scope_type, scope_id, CURRENT_TIMESTAMP, 'baseline'
FROM decisions
ON CONFLICT DO NOTHING;

INSERT INTO task_revisions (
  tenant_id, task_id, capture_seq, task_revision, title, assignee_id,
  status, archived_from_status, due_at, source_ref, project_id,
  stored_by, session_ref, scope_type, scope_id, captured_at, capture_kind
)
SELECT t.tenant_id, t.id, 1, t.revision, t.title, t.assignee_id, t.status,
       t.archived_from_status, t.due_at, t.source_ref, t.project_id, t.stored_by,
       t.session_ref, t.scope_type, t.scope_id, CURRENT_TIMESTAMP, 'baseline'
FROM tasks t
WHERE NOT EXISTS (
  SELECT 1 FROM task_revisions r WHERE r.tenant_id = t.tenant_id AND r.task_id = t.id
);

INSERT INTO fact_revisions (
  tenant_id, fact_id, capture_seq, key, value_json, confidence,
  source_ref, category, memory_tier, project_id, valid_from, valid_until,
  stale_at, supersedes_fact_id, linked_fact_id, link_kind, stored_by,
  session_ref, scope_type, scope_id, agent_id, captured_at, capture_kind
)
SELECT f.tenant_id, f.id, 1, f.key, f.value_json, f.confidence,
       f.source_ref, f.category, f.memory_tier, f.project_id, f.valid_from, f.valid_until,
       f.stale_at, f.supersedes_fact_id, f.linked_fact_id, f.link_kind, f.stored_by,
       f.session_ref, f.scope_type, f.scope_id, f.agent_id, CURRENT_TIMESTAMP, 'baseline'
FROM facts f
WHERE NOT EXISTS (
  SELECT 1 FROM fact_revisions r WHERE r.tenant_id = f.tenant_id AND r.fact_id = f.id
);

INSERT INTO working_state_revisions (
  tenant_id, scope_type, scope_id, state_key, version, source_event_id,
  captured_at, capture_kind
)
SELECT tenant_id, scope_type, scope_id, state_key, version, source_event_id,
       CURRENT_TIMESTAMP, 'baseline'
FROM working_state
ON CONFLICT DO NOTHING;

UPDATE event_log
SET event_type = event_type
WHERE resource_type IS NULL AND (
     source_ref ~ '^(fact|decision|task|convention)://'
  OR event_type = ANY(ARRAY['fact', 'decision', 'task', 'convention',
       'auto.brain_upsert_fact', 'auto.upsert_fact',
       'auto.brain_record_decision', 'auto.record_decision',
       'auto.brain_record_task', 'auto.record_task'])
  OR event_type LIKE 'fact.%'
  OR event_type LIKE 'decision.%'
  OR event_type LIKE 'task.%'
  OR event_type LIKE 'convention.%'
  OR event_type LIKE 'knowledge.fact_%'
  OR event_type LIKE 'knowledge.decision_%'
  OR event_type LIKE 'knowledge.task_%'
  OR event_type LIKE 'knowledge.convention_%'
);

UPDATE conventions
SET archived_at = updated_at,
    value = substring(value FROM 12)
WHERE value LIKE '[ARCHIVED] %';

DO $$
DECLARE
  affected RECORD;
  repair_event_id TEXT;
BEGIN
  FOR affected IN
    SELECT DISTINCT tenant_id FROM (
      SELECT f.tenant_id FROM facts f
        JOIN connections c ON c.tenant_id = f.tenant_id AND f.stored_by = 'connection:' || c.id
        WHERE f.scope_type = 'org' AND f.scope_id = 'system' AND f.source_ref LIKE 'source://%'
      UNION
      SELECT d.tenant_id FROM decisions d
        JOIN connections c ON c.tenant_id = d.tenant_id AND d.stored_by = 'connection:' || c.id
        WHERE d.scope_type = 'org' AND d.scope_id = 'system' AND d.source_ref LIKE 'source://%'
      UNION
      SELECT t.tenant_id FROM tasks t
        JOIN connections c ON c.tenant_id = t.tenant_id AND t.stored_by = 'connection:' || c.id
        WHERE t.scope_type = 'org' AND t.scope_id = 'system' AND t.source_ref LIKE 'source://%'
      UNION
      SELECT a.tenant_id FROM artifacts a
        JOIN connections c ON c.tenant_id = a.tenant_id AND a.stored_by = 'connection:' || c.id
        WHERE a.scope_type = 'org' AND a.scope_id = 'system'
      UNION
      SELECT f.tenant_id FROM knowledge_folders f
        JOIN connections c ON c.tenant_id = f.tenant_id AND f.created_by = 'connection:' || c.id
        WHERE f.scope_type = 'org' AND f.scope_id = 'system'
    ) candidates
  LOOP
    UPDATE facts f SET scope_id = f.tenant_id
      WHERE f.tenant_id = affected.tenant_id AND f.scope_type = 'org' AND f.scope_id = 'system'
        AND f.source_ref LIKE 'source://%'
        AND EXISTS (SELECT 1 FROM connections c WHERE c.tenant_id = f.tenant_id
          AND f.stored_by = 'connection:' || c.id);
    UPDATE decisions d SET scope_id = d.tenant_id
      WHERE d.tenant_id = affected.tenant_id AND d.scope_type = 'org' AND d.scope_id = 'system'
        AND d.source_ref LIKE 'source://%'
        AND EXISTS (SELECT 1 FROM connections c WHERE c.tenant_id = d.tenant_id
          AND d.stored_by = 'connection:' || c.id);
    UPDATE tasks t SET scope_id = t.tenant_id
      WHERE t.tenant_id = affected.tenant_id AND t.scope_type = 'org' AND t.scope_id = 'system'
        AND t.source_ref LIKE 'source://%'
        AND EXISTS (SELECT 1 FROM connections c WHERE c.tenant_id = t.tenant_id
          AND t.stored_by = 'connection:' || c.id);
    UPDATE artifacts a SET scope_id = a.tenant_id
      WHERE a.tenant_id = affected.tenant_id AND a.scope_type = 'org' AND a.scope_id = 'system'
        AND EXISTS (SELECT 1 FROM connections c WHERE c.tenant_id = a.tenant_id
          AND a.stored_by = 'connection:' || c.id);
    UPDATE knowledge_folders f SET scope_id = f.tenant_id
      WHERE f.tenant_id = affected.tenant_id AND f.scope_type = 'org' AND f.scope_id = 'system'
        AND EXISTS (SELECT 1 FROM connections c WHERE c.tenant_id = f.tenant_id
          AND f.created_by = 'connection:' || c.id);

    repair_event_id := 'evt_connector_scope_' || md5(affected.tenant_id);
    INSERT INTO event_log
      (id, tenant_id, scope_type, scope_id, event_type, actor_id, source_type,
       source_ref, payload_json, provenance_json, idempotency_key)
    VALUES
      (repair_event_id, affected.tenant_id, 'org', affected.tenant_id,
       'connector.scope_repaired', 'system', 'migration', 'migration://connector_scope_repair',
       jsonb_build_object('summary', 'Connector records moved to the tenant org scope'),
       jsonb_build_object('source', 'migration:continuity_triggers',
         'storedBy', 'system', 'capturedAt', now()), repair_event_id)
    ON CONFLICT DO NOTHING;
    INSERT INTO working_state
      (tenant_id, scope_type, scope_id, state_key, state_value, version, source_event_id)
    VALUES
      (affected.tenant_id, 'org', affected.tenant_id, 'last_event',
       jsonb_build_object('eventId', repair_event_id, 'eventType', 'connector.scope_repaired',
         'actorId', 'system', 'sourceRef', 'migration://connector_scope_repair',
         'scope', jsonb_build_object('scopeType', 'org', 'scopeId', affected.tenant_id),
         'payload', jsonb_build_object('summary', 'Connector records moved to the tenant org scope'),
         'observedAt', now()), 1, repair_event_id)
    ON CONFLICT (tenant_id, scope_type, scope_id, state_key)
    DO UPDATE SET state_value = EXCLUDED.state_value,
      version = working_state.version + 1,
      source_event_id = EXCLUDED.source_event_id,
      updated_at = now();
  END LOOP;
END $$;
