CREATE TABLE "run_provenance" (
	"run_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"evidence" jsonb NOT NULL,
	"collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_provenance_pkey" PRIMARY KEY("run_id","attempt")
);
--> statement-breakpoint
ALTER TABLE "runner_instances" ADD COLUMN "image_reference" text;--> statement-breakpoint
ALTER TABLE "run_provenance" ADD CONSTRAINT "run_provenance_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;