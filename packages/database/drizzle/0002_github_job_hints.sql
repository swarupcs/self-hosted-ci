CREATE TABLE "github_job_hints" (
	"job_id" bigint PRIMARY KEY NOT NULL,
	"repo_id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"delivery_id" uuid NOT NULL,
	"stage" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"queued_webhook_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_job_hints" ADD CONSTRAINT "github_job_hints_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "repositories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_job_hints_due" ON "github_job_hints" USING btree ("next_attempt_at","job_id");