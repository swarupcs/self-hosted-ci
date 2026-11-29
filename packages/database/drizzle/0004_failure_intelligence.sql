CREATE TABLE "failure_analyses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" bigint NOT NULL,
	"context_hash" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"state" text NOT NULL,
	"result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_failures" (
	"job_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"category" text NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"evidence" text,
	"next_action" text NOT NULL,
	"retryable" boolean DEFAULT false NOT NULL,
	"log_excerpt" text,
	"log_fetched_at" timestamp with time zone,
	"state" text DEFAULT 'new' NOT NULL,
	"notes" text,
	"fixing_commit" text,
	"resolution_url" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_failures_job_id_attempt_pk" PRIMARY KEY("job_id","attempt")
);
--> statement-breakpoint
ALTER TABLE "failure_analyses" ADD CONSTRAINT "failure_analyses_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_failures" ADD CONSTRAINT "job_failures_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "failure_analyses_context" ON "failure_analyses" USING btree ("context_hash","created_at");--> statement-breakpoint
CREATE INDEX "failure_analyses_job" ON "failure_analyses" USING btree ("job_id","created_at");--> statement-breakpoint
CREATE INDEX "failure_analyses_recent" ON "failure_analyses" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "job_failures_fingerprint" ON "job_failures" USING btree ("fingerprint","created_at");--> statement-breakpoint
CREATE INDEX "job_failures_recent" ON "job_failures" USING btree ("created_at","job_id");