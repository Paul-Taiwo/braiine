CREATE OR REPLACE FUNCTION one_brain_event_resource_before() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.resource_type := NULL;
  NEW.resource_id := NULL;

  IF NEW.source_ref ~ '^(fact|decision|task|convention|artifact|folder)://' THEN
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
      WHEN NEW.event_type = 'artifact' OR NEW.event_type LIKE 'artifact.%'
        OR NEW.event_type LIKE 'knowledge.artifact_%'
        THEN 'artifact'
      WHEN NEW.event_type = 'folder' OR NEW.event_type LIKE 'folder.%'
        OR NEW.event_type LIKE 'knowledge.folder_%'
        THEN 'folder'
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

UPDATE event_log SET event_type = event_type WHERE resource_type IS NULL AND (source_ref ~ '^(artifact|folder)://' OR event_type = 'artifact' OR event_type LIKE 'artifact.%' OR event_type LIKE 'knowledge.artifact_%' OR event_type = 'folder' OR event_type LIKE 'folder.%' OR event_type LIKE 'knowledge.folder_%');
