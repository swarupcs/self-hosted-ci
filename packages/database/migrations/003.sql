-- Scheduling modes, switch state machine, step-up authentication, GitHub operation tracking,
-- notification delivery and bounded analytics aggregation.
ALTER TABLE servers ADD COLUMN priority integer NOT NULL DEFAULT 100 CHECK(priority BETWEEN 0 AND 1000);
ALTER TABLE servers ADD COLUMN rotation_requested boolean NOT NULL DEFAULT false;
ALTER TABLE servers ADD COLUMN agent_state jsonb;
ALTER TABLE servers ADD COLUMN provider text CHECK(provider IS NULL OR length(provider)<=80);
ALTER TABLE server_switch_operations ADD COLUMN forced boolean NOT NULL DEFAULT false;
ALTER TABLE server_switch_operations ADD COLUMN attempts integer NOT NULL DEFAULT 1;
ALTER TABLE server_switch_operations ADD COLUMN drain_timeout_minutes integer NOT NULL DEFAULT 30 CHECK(drain_timeout_minutes BETWEEN 5 AND 720);
ALTER TABLE server_switch_operations ADD COLUMN history jsonb NOT NULL DEFAULT '[]';
DROP INDEX one_pending_switch;
UPDATE server_switch_operations SET state='failed',reason=coalesce(reason,'Superseded by switch state machine upgrade') WHERE state NOT IN ('requested','validating','draining','waiting_for_cleanup','activating','completed','failed','cancelled','blocked','rolled_back');
ALTER TABLE server_switch_operations ADD CONSTRAINT switch_state CHECK(state IN ('requested','validating','draining','waiting_for_cleanup','activating','completed','failed','cancelled','blocked','rolled_back'));
CREATE UNIQUE INDEX one_pending_switch ON server_switch_operations((true)) WHERE state IN ('requested','validating','draining','waiting_for_cleanup','activating','blocked');
ALTER TABLE sessions ADD COLUMN authenticated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE sessions ADD COLUMN method text NOT NULL DEFAULT 'password' CHECK(method IN ('password','github'));
ALTER TABLE users ADD COLUMN github_id bigint UNIQUE;
CREATE TABLE oauth_states(state_hash text PRIMARY KEY,verifier text NOT NULL,expires_at timestamptz NOT NULL);
CREATE TABLE github_operations(id uuid PRIMARY KEY,kind text NOT NULL CHECK(kind IN ('dispatch','cancel','rerun','rerun-failed','enable','disable')),target text NOT NULL,repo_id bigint REFERENCES repositories(id),state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','pending','confirmed','failed','unconfirmed')),detail jsonb NOT NULL DEFAULT '{}',error text,actor text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX github_operation_state ON github_operations(state,created_at);
CREATE TABLE job_scheduling_decisions(job_id bigint PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,reason text NOT NULL,unschedulable boolean NOT NULL DEFAULT false,server_id uuid REFERENCES servers(id),updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE notifications ADD COLUMN delivered_at timestamptz;
ALTER TABLE notifications ADD COLUMN delivery_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN delivery_error text;
CREATE INDEX notification_delivery ON notifications(delivered_at,delivery_attempts) WHERE delivered_at IS NULL;
ALTER TABLE backup_records ADD COLUMN remote_location text;
CREATE TABLE server_metrics_hourly(server_id uuid NOT NULL REFERENCES servers(id) ON DELETE CASCADE,hour timestamptz NOT NULL,cpu real,memory real,disk real,samples integer NOT NULL,PRIMARY KEY(server_id,hour));
ALTER TABLE runner_instances ADD COLUMN started_at timestamptz;
ALTER TABLE runner_instances ADD COLUMN completed_at timestamptz;
CREATE INDEX audit_history ON audit_logs(created_at);
CREATE INDEX operational_history ON operational_events(created_at);
INSERT INTO system_settings(key,value) VALUES('retention','{"auditDays":365,"eventDays":90,"metricDays":7,"logDays":7}') ON CONFLICT DO NOTHING;
UPDATE system_settings SET value=value||'{"failover":{"enabled":false,"fallbackServerId":null},"defaultProfile":null,"maxQueueAgeHours":24}'::jsonb WHERE key='scheduler';
-- Duplicate provisioning is prevented by the job_reservations primary key. Fenced (orphaned)
-- and terminating runners must not block an explicitly authorized re-provisioning of their job.
DROP INDEX one_runner_per_job;
CREATE UNIQUE INDEX one_runner_per_job ON runner_instances(job_id) WHERE state NOT IN ('destroyed','failed','orphaned','terminating','cleanup_pending');
