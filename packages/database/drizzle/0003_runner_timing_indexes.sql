CREATE INDEX "runner_actual_job" ON "runner_instances" USING btree ("actual_job_id");--> statement-breakpoint
CREATE INDEX "runner_requested_job" ON "runner_instances" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "runner_lifecycle_timing" ON "runner_lifecycle_events" USING btree ("runner_name","state","created_at");