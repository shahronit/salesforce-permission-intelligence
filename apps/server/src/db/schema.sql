CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  user_id TEXT
);

CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  alias TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  verified_org_id TEXT,
  org_name TEXT,
  instance_url TEXT,
  instance_name TEXT,
  organization_type TEXT,
  api_version TEXT,
  is_sandbox INTEGER,
  username TEXT,
  last_validated_at TEXT,
  last_extraction_at TEXT,
  status TEXT NOT NULL DEFAULT 'Unknown',
  capabilities_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_configs (
  id TEXT PRIMARY KEY,
  name TEXT,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  org_id TEXT,
  org_name TEXT,
  environment_label TEXT,
  status TEXT NOT NULL,
  stage TEXT,
  config_json TEXT NOT NULL,
  initiator TEXT,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER,
  retrieved_records INTEGER DEFAULT 0,
  processed_records INTEGER DEFAULT 0,
  exported_records INTEGER DEFAULT 0,
  warning_count INTEGER DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  completeness TEXT DEFAULT 'Not Assessed',
  completeness_pct REAL,
  cancel_requested INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  name TEXT,
  batch_id TEXT
);

CREATE TABLE IF NOT EXISTS run_stages (
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  message TEXT,
  PRIMARY KEY (run_id, stage_id)
);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  stage_id TEXT,
  message TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, id);

CREATE TABLE IF NOT EXISTS exceptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  category TEXT,
  severity TEXT NOT NULL,
  code TEXT,
  message TEXT NOT NULL,
  detail TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS generated_files (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT,
  filename TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  row_count INTEGER,
  byte_size INTEGER,
  sha256 TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_public_groups (
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT,
  user_name TEXT,
  group_id TEXT NOT NULL,
  group_name TEXT,
  group_developer_name TEXT,
  membership TEXT,
  via TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, user_id, group_id)
);

CREATE TABLE IF NOT EXISTS run_scope (
  run_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  resolved_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS category_coverage (
  run_id TEXT NOT NULL,
  category TEXT NOT NULL,
  intended_scope TEXT,
  retrieval_source TEXT,
  retrieved_count INTEGER,
  exported_count INTEGER,
  status TEXT,
  completeness TEXT,
  exception_detail TEXT,
  PRIMARY KEY (run_id, category)
);

CREATE TABLE IF NOT EXISTS sf_users (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  username TEXT,
  name TEXT,
  profile_id TEXT,
  profile_name TEXT,
  user_role_id TEXT,
  role_name TEXT,
  department TEXT,
  title TEXT,
  is_active INTEGER,
  user_type TEXT,
  license_id TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_profiles (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT,
  user_license TEXT,
  description TEXT,
  permission_set_id TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_permission_sets (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  label TEXT,
  api_name TEXT,
  description TEXT,
  namespace TEXT,
  license TEXT,
  type TEXT,
  is_owned_by_profile INTEGER,
  profile_id TEXT,
  is_custom INTEGER,
  has_activation_required INTEGER,
  assignment_count INTEGER,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_psg (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  developer_name TEXT,
  master_label TEXT,
  description TEXT,
  status TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_psg_components (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  permission_set_group_id TEXT,
  permission_set_id TEXT,
  permission_set_name TEXT,
  is_muting INTEGER,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_muting_ps (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  master_label TEXT,
  developer_name TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_ps_assignments (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  assignee_id TEXT,
  assignee_username TEXT,
  permission_set_id TEXT,
  permission_set_name TEXT,
  permission_set_group_id TEXT,
  is_profile INTEGER,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_licenses (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT,
  name TEXT,
  total_licenses INTEGER,
  used_licenses INTEGER,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, kind, id)
);

CREATE TABLE IF NOT EXISTS perm_object (
  run_id TEXT NOT NULL,
  permission_set_id TEXT NOT NULL,
  permission_set_name TEXT,
  sobject_type TEXT NOT NULL,
  permissions_create TEXT,
  permissions_read TEXT,
  permissions_edit TEXT,
  permissions_delete TEXT,
  permissions_view_all TEXT,
  permissions_modify_all TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, permission_set_id, sobject_type)
);

CREATE TABLE IF NOT EXISTS perm_field (
  run_id TEXT NOT NULL,
  permission_set_id TEXT NOT NULL,
  permission_set_name TEXT,
  sobject_type TEXT NOT NULL,
  field TEXT NOT NULL,
  permissions_read TEXT,
  permissions_edit TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, permission_set_id, sobject_type, field)
);

CREATE TABLE IF NOT EXISTS perm_record_type (
  run_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  parent_name TEXT NOT NULL,
  sobject_type TEXT NOT NULL,
  record_type_label TEXT,
  developer_name TEXT NOT NULL,
  record_type_id TEXT,
  visible TEXT,
  is_default TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, source_kind, parent_name, sobject_type, developer_name)
);

CREATE TABLE IF NOT EXISTS perm_system (
  run_id TEXT NOT NULL,
  permission_set_id TEXT NOT NULL,
  permission_set_name TEXT,
  permission_name TEXT NOT NULL,
  granted TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, permission_set_id, permission_name)
);

CREATE TABLE IF NOT EXISTS perm_setup_entity (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  parent_name TEXT,
  setup_entity_id TEXT,
  setup_entity_type TEXT,
  setup_entity_name TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS perm_tab (
  run_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  parent_name TEXT,
  tab_name TEXT NOT NULL,
  visibility TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, parent_id, tab_name)
);

CREATE TABLE IF NOT EXISTS sharing_owd (
  run_id TEXT NOT NULL,
  qualified_api_name TEXT NOT NULL,
  label TEXT,
  internal_sharing_model TEXT,
  external_sharing_model TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, qualified_api_name)
);

CREATE TABLE IF NOT EXISTS sharing_rules (
  run_id TEXT NOT NULL,
  object_api_name TEXT NOT NULL,
  rule_name TEXT NOT NULL,
  rule_type TEXT,
  access_level TEXT,
  shared_to TEXT,
  criteria TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, object_api_name, rule_name)
);

CREATE TABLE IF NOT EXISTS restriction_rules (
  run_id TEXT NOT NULL,
  full_name TEXT NOT NULL,
  kind TEXT,
  target_entity TEXT,
  active TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, kind, full_name)
);

CREATE TABLE IF NOT EXISTS sf_roles (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT,
  developer_name TEXT,
  parent_role_id TEXT,
  rollup_description TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_groups (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT,
  developer_name TEXT,
  type TEXT,
  related_id TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS sf_group_members (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  group_id TEXT,
  user_or_group_id TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS team_territory (
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT,
  detail_json TEXT,
  source_channel TEXT,
  extraction_status TEXT,
  PRIMARY KEY (run_id, kind, id)
);

CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  business_role TEXT,
  mapping_criteria TEXT,
  mapping_status TEXT NOT NULL DEFAULT 'Proposed',
  mapping_source TEXT,
  last_validated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS persona_mappings (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  subject_name TEXT,
  criteria TEXT,
  status TEXT NOT NULL DEFAULT 'Proposed',
  evidence_json TEXT,
  source TEXT,
  environment_id TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS persona_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id TEXT,
  action TEXT NOT NULL,
  actor TEXT,
  detail TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS effective_access (
  run_id TEXT NOT NULL,
  persona_id TEXT,
  persona_name TEXT,
  representative_user_id TEXT,
  representative_username TEXT,
  resource TEXT NOT NULL,
  field_or_record_type TEXT,
  dimension TEXT NOT NULL,
  assessed_result TEXT,
  granting_source TEXT,
  constraints TEXT,
  evidence_source TEXT,
  assessment_method TEXT,
  verification_status TEXT,
  limitations TEXT,
  variance_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_effective_run ON effective_access(run_id, persona_id);

CREATE TABLE IF NOT EXISTS comparisons (
  id TEXT PRIMARY KEY,
  production_run_id TEXT NOT NULL,
  sandbox_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  name TEXT,
  left_label TEXT,
  right_label TEXT,
  batch_id TEXT
);

CREATE TABLE IF NOT EXISTS comparison_rows (
  comparison_id TEXT NOT NULL,
  category TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  resource_api_name TEXT,
  production_value TEXT,
  sandbox_value TEXT,
  difference_status TEXT,
  source_metadata TEXT,
  explanation TEXT,
  review_status TEXT DEFAULT 'Unreviewed',
  PRIMARY KEY (comparison_id, category, resource_key)
);

CREATE TABLE IF NOT EXISTS validations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  name TEXT,
  source_filename TEXT NOT NULL,
  status TEXT NOT NULL,
  sheets_json TEXT NOT NULL,
  mapping_json TEXT,
  summary_json TEXT,
  created_at TEXT NOT NULL,
  checked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_validations_run ON validations(run_id, created_at);

CREATE TABLE IF NOT EXISTS validation_rows (
  validation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  source_sheet TEXT,
  source_row INTEGER,
  subject_type TEXT,
  subject TEXT,
  access_type TEXT NOT NULL,
  item TEXT,
  expected TEXT,
  actual TEXT,
  result TEXT NOT NULL,
  explanation TEXT,
  actual_json TEXT,
  PRIMARY KEY (validation_id, seq)
);

CREATE TABLE IF NOT EXISTS matrix_links (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_title TEXT,
  environment_id TEXT NOT NULL,
  run_config_json TEXT NOT NULL,
  sheets_json TEXT NOT NULL,
  jira_jql TEXT,
  trigger_status TEXT NOT NULL DEFAULT 'Ready for QA',
  allowed_movers_json TEXT NOT NULL DEFAULT '[]',
  comment_on_ticket INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS matrix_syncs (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  ticket_key TEXT NOT NULL,
  ticket_summary TEXT,
  moved_by TEXT,
  transitioned_at TEXT NOT NULL,
  reuse_run_id TEXT,
  run_id TEXT,
  validation_id TEXT,
  status TEXT NOT NULL,
  stage TEXT,
  output_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (link_id, ticket_key, transitioned_at)
);

CREATE INDEX IF NOT EXISTS idx_matrix_syncs_link ON matrix_syncs(link_id, created_at);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  last_run_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);

-- Profile-level permissions: rows granted through a profile's own permission set, keyed by profile name.
-- row_key is the base table rowid, used for keyset paging.
DROP VIEW IF EXISTS v_profile_object_permissions;
CREATE VIEW v_profile_object_permissions AS
SELECT o.rowid AS row_key, o.run_id, pr.name AS profile_name, pr.user_license, o.sobject_type,
       o.permissions_create, o.permissions_read, o.permissions_edit, o.permissions_delete,
       o.permissions_view_all, o.permissions_modify_all, o.source_channel, o.extraction_status
FROM perm_object o
JOIN sf_profiles pr ON pr.run_id = o.run_id AND pr.permission_set_id = o.permission_set_id;

DROP VIEW IF EXISTS v_profile_field_permissions;
CREATE VIEW v_profile_field_permissions AS
SELECT f.rowid AS row_key, f.run_id, pr.name AS profile_name, pr.user_license, f.sobject_type, f.field,
       f.permissions_read, f.permissions_edit, f.source_channel, f.extraction_status
FROM perm_field f
JOIN sf_profiles pr ON pr.run_id = f.run_id AND pr.permission_set_id = f.permission_set_id;

DROP VIEW IF EXISTS v_profile_system_permissions;
CREATE VIEW v_profile_system_permissions AS
SELECT s.rowid AS row_key, s.run_id, pr.name AS profile_name, pr.user_license, s.permission_name, s.granted,
       s.source_channel, s.extraction_status
FROM perm_system s
JOIN sf_profiles pr ON pr.run_id = s.run_id AND pr.permission_set_id = s.permission_set_id;

DROP VIEW IF EXISTS v_profile_tab_settings;
CREATE VIEW v_profile_tab_settings AS
SELECT t.rowid AS row_key, t.run_id, pr.name AS profile_name, pr.user_license, t.tab_name, t.visibility,
       t.source_channel, t.extraction_status
FROM perm_tab t
JOIN sf_profiles pr ON pr.run_id = t.run_id AND pr.permission_set_id = t.parent_id;

DROP VIEW IF EXISTS v_profile_setup_access;
CREATE VIEW v_profile_setup_access AS
SELECT e.rowid AS row_key, e.run_id, pr.name AS profile_name, pr.user_license, e.setup_entity_type,
       e.setup_entity_name, e.setup_entity_id, e.source_channel, e.extraction_status
FROM perm_setup_entity e
JOIN sf_profiles pr ON pr.run_id = e.run_id AND pr.permission_set_id = e.parent_id;
