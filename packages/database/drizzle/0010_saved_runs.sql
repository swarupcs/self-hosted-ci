CREATE TABLE "saved_runs" (
	"user_id" uuid NOT NULL,
	"run_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_runs_pkey" PRIMARY KEY("user_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "saved_runs" ADD CONSTRAINT "saved_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_runs" ADD CONSTRAINT "saved_runs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_runs_run" ON "saved_runs" USING btree ("run_id");