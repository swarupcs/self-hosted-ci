CREATE TABLE "build_cache_entries" (
	"repo_id" bigint NOT NULL,
	"key" text NOT NULL,
	"digest" text NOT NULL,
	"tag" text,
	"duration" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "build_cache_entries_repo_id_key_pk" PRIMARY KEY("repo_id","key")
);
--> statement-breakpoint
CREATE TABLE "build_cache_leases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo_id" bigint NOT NULL,
	"digest" text,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "build_cache_namespaces" (
	"repo_id" bigint PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"writable" boolean DEFAULT false NOT NULL,
	"quota_bytes" bigint NOT NULL,
	"retention_days" integer NOT NULL,
	"hits" bigint DEFAULT 0 NOT NULL,
	"misses" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "build_cache_objects" (
	"repo_id" bigint NOT NULL,
	"digest" text NOT NULL,
	"file_id" uuid NOT NULL,
	"size" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "build_cache_objects_repo_id_digest_pk" PRIMARY KEY("repo_id","digest"),
	CONSTRAINT "build_cache_objects_file_id_unique" UNIQUE("file_id")
);
--> statement-breakpoint
ALTER TABLE "build_cache_entries" ADD CONSTRAINT "build_cache_entries_repo_id_digest_build_cache_objects_repo_id_digest_fk" FOREIGN KEY ("repo_id","digest") REFERENCES "build_cache_objects"("repo_id","digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "build_cache_leases" ADD CONSTRAINT "build_cache_leases_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "build_cache_namespaces"("repo_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "build_cache_namespaces" ADD CONSTRAINT "build_cache_namespaces_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "repositories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "build_cache_objects" ADD CONSTRAINT "build_cache_objects_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "build_cache_namespaces"("repo_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "build_cache_access" ON "build_cache_entries" USING btree ("accessed_at");--> statement-breakpoint
CREATE INDEX "build_cache_references" ON "build_cache_entries" USING btree ("repo_id","digest");--> statement-breakpoint
CREATE INDEX "build_cache_lease_expiry" ON "build_cache_leases" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "build_cache_lease_object" ON "build_cache_leases" USING btree ("repo_id","digest");