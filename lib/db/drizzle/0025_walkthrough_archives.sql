CREATE TABLE "walkthrough_archives" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" integer NOT NULL,
	"report_id" integer,
	"dropbox_path" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"archived_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "walkthrough_archives_dropbox_path_unique" UNIQUE("dropbox_path")
);
--> statement-breakpoint
CREATE INDEX "walkthrough_archives_archived_at_idx" ON "walkthrough_archives" USING btree ("archived_at");