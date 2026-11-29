CREATE TABLE "ci_observations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ci_observations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ci_observation_key" UNIQUE("run_id","attempt","kind","source","key")
);
--> statement-breakpoint
ALTER TABLE "ci_observations" ADD CONSTRAINT "ci_observations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ci_observation_cursor" ON "ci_observations" USING btree ("run_id","attempt","id");--> statement-breakpoint
CREATE INDEX "ci_observation_retention" ON "ci_observations" USING btree ("created_at");