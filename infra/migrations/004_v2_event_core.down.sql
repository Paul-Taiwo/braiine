DROP INDEX IF EXISTS idx_commitments_tenant_scope_status;
DROP INDEX IF EXISTS idx_conventions_tenant_scope_category;
DROP INDEX IF EXISTS idx_working_state_tenant_scope;
DROP INDEX IF EXISTS idx_event_links_tenant_linked_event;
DROP INDEX IF EXISTS idx_event_links_tenant_event;
DROP INDEX IF EXISTS idx_event_log_tenant_event_type_created;
DROP INDEX IF EXISTS idx_event_log_tenant_scope_created;

DROP TABLE IF EXISTS commitments;
DROP TABLE IF EXISTS conventions;
DROP TABLE IF EXISTS working_state;
DROP TABLE IF EXISTS event_links;
DROP TABLE IF EXISTS event_log;
