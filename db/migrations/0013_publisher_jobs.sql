CREATE TABLE IF NOT EXISTS "publisher_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"message_id" uuid,
	"status" text DEFAULT 'proposed' NOT NULL,
	"source" text NOT NULL,
	"brief" text,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"accounts" jsonb NOT NULL,
	"items" jsonb NOT NULL,
	"total" integer NOT NULL,
	"written" integer DEFAULT 0 NOT NULL,
	"scheduled" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"error" text,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "publisher_jobs" ADD CONSTRAINT "publisher_jobs_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_jobs_user_idx" ON "publisher_jobs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_jobs_active_idx" ON "publisher_jobs" USING btree ("status") WHERE "status" in ('writing','scheduling');--> statement-breakpoint
ALTER TABLE "publisher_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "publisher_jobs" FROM authenticated, anon;
