-- Backfill project_id from vector metadata where available
UPDATE facts f
SET project_id = vr.project_id
FROM (
  SELECT source_id, NULLIF(metadata_json->>'projectId', '') AS project_id
  FROM vector_records
  WHERE source_table = 'facts'
    AND metadata_json ? 'projectId'
) vr
WHERE f.id = vr.source_id
  AND f.project_id IS NULL
  AND vr.project_id IS NOT NULL;

UPDATE decisions d
SET project_id = vr.project_id
FROM (
  SELECT source_id, NULLIF(metadata_json->>'projectId', '') AS project_id
  FROM vector_records
  WHERE source_table = 'decisions'
    AND metadata_json ? 'projectId'
) vr
WHERE d.id = vr.source_id
  AND d.project_id IS NULL
  AND vr.project_id IS NOT NULL;

UPDATE tasks t
SET project_id = vr.project_id
FROM (
  SELECT source_id, NULLIF(metadata_json->>'projectId', '') AS project_id
  FROM vector_records
  WHERE source_table = 'tasks'
    AND metadata_json ? 'projectId'
) vr
WHERE t.id = vr.source_id
  AND t.project_id IS NULL
  AND vr.project_id IS NOT NULL;
