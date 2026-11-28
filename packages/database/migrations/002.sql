CREATE TABLE authentication_limits(key text PRIMARY KEY, attempts integer NOT NULL, reset_at timestamptz NOT NULL);
CREATE INDEX authentication_limit_retention ON authentication_limits(reset_at);
CREATE TABLE workflow_run_attempts(run_id bigint NOT NULL REFERENCES workflow_runs(id),attempt integer NOT NULL,status text NOT NULL,conclusion text,metadata jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(run_id,attempt));
CREATE TABLE job_attempts(job_id bigint NOT NULL,attempt integer NOT NULL,run_id bigint NOT NULL REFERENCES workflow_runs(id),status text NOT NULL,conclusion text,runner_id bigint,metadata jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(job_id,attempt));
CREATE TABLE job_status_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,job_id bigint NOT NULL,attempt integer NOT NULL,status text NOT NULL,conclusion text,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX job_status_history ON job_status_events(job_id,created_at);
CREATE TABLE github_webhook_deliveries(id uuid PRIMARY KEY,event text NOT NULL,received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE runner_profile_versions(id uuid PRIMARY KEY,profile_id uuid NOT NULL REFERENCES runner_profiles(id),config jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE server_configuration_versions(server_id uuid NOT NULL REFERENCES servers(id),version integer NOT NULL,configuration jsonb NOT NULL,state text NOT NULL DEFAULT 'pending',command_id uuid REFERENCES agent_commands(id),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(server_id,version));
CREATE TABLE runner_log_chunks(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,server_id uuid NOT NULL REFERENCES servers(id),runner_name text NOT NULL REFERENCES runner_instances(name),sequence integer NOT NULL,text text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(runner_name,sequence));
CREATE INDEX runner_log_history ON runner_log_chunks(runner_name,id);
CREATE TABLE notification_preferences(id integer PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT false,events jsonb NOT NULL DEFAULT '["runner.failed","server.switch.completed","backup.completed"]');
INSERT INTO notification_preferences(id) VALUES(1);
CREATE TABLE notifications(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,event text NOT NULL,target text,detail jsonb NOT NULL,read_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE operational_tasks(id uuid PRIMARY KEY,type text NOT NULL CHECK(type IN ('backup','restore-validation')),state text NOT NULL DEFAULT 'pending',reference_id uuid REFERENCES backup_records(id),error text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE backup_records ADD COLUMN checksum text,ADD COLUMN bytes bigint,ADD COLUMN state text NOT NULL DEFAULT 'pending';
ALTER TABLE repositories ADD COLUMN last_served_at timestamptz,ADD COLUMN next_poll_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE runner_instances ADD COLUMN registration_attempts integer NOT NULL DEFAULT 0,ADD COLUMN retry_after timestamptz,ADD COLUMN failure_reason text;
ALTER TABLE agent_events ADD COLUMN runner_name text REFERENCES runner_instances(name),ADD COLUMN command_id uuid REFERENCES agent_commands(id);
ALTER TABLE server_switch_operations ADD COLUMN previous_policy jsonb,ADD COLUMN fencing_evidence jsonb;
CREATE TABLE scheduler_state(key text PRIMARY KEY,value jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE agent_commands ADD COLUMN sequence bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX agent_command_sequence ON agent_commands(server_id,sequence);
CREATE TABLE registration_failures(job_id bigint PRIMARY KEY REFERENCES jobs(id),attempts integer NOT NULL DEFAULT 1,retry_after timestamptz NOT NULL,last_error text NOT NULL);
CREATE FUNCTION capture_run_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO workflow_run_attempts(run_id,attempt,status,conclusion,metadata) VALUES(NEW.id,NEW.attempt,NEW.status,NEW.conclusion,NEW.metadata)
 ON CONFLICT(run_id,attempt) DO UPDATE SET status=excluded.status,conclusion=excluded.conclusion,metadata=excluded.metadata,updated_at=now();
 RETURN NEW;
END $$;
CREATE TRIGGER run_attempt_history AFTER INSERT OR UPDATE ON workflow_runs FOR EACH ROW EXECUTE FUNCTION capture_run_attempt();
CREATE FUNCTION capture_job_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO job_attempts(job_id,attempt,run_id,status,conclusion,runner_id,metadata) VALUES(NEW.id,NEW.attempt,NEW.run_id,NEW.status,NEW.conclusion,NEW.runner_id,NEW.metadata)
 ON CONFLICT(job_id,attempt) DO UPDATE SET status=excluded.status,conclusion=excluded.conclusion,runner_id=excluded.runner_id,metadata=excluded.metadata,updated_at=now();
 IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status OR OLD.conclusion IS DISTINCT FROM NEW.conclusion THEN
 INSERT INTO job_status_events(job_id,attempt,status,conclusion) VALUES(NEW.id,NEW.attempt,NEW.status,NEW.conclusion);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER job_attempt_history AFTER INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION capture_job_attempt();
INSERT INTO workflow_run_attempts SELECT id,attempt,status,conclusion,metadata,updated_at FROM workflow_runs;
INSERT INTO job_attempts SELECT id,attempt,run_id,status,conclusion,runner_id,metadata,updated_at FROM jobs;
