CREATE TABLE IF NOT EXISTS "ai_runners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text DEFAULT 'My computer' NOT NULL,
	"token_hash" text NOT NULL,
	"engine" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);--> statement-breakpoint
ALTER TABLE "ai_runners" ADD CONSTRAINT "ai_runners_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_runners_token_hash" ON "ai_runners" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_runners_user_idx" ON "ai_runners" USING btree ("user_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ai_remote_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"system" text NOT NULL,
	"prompt" text NOT NULL,
	"max_tokens" integer NOT NULL,
	"json" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"runner_id" uuid,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "ai_remote_jobs" ADD CONSTRAINT "ai_remote_jobs_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_remote_jobs_user_key" ON "ai_remote_jobs" USING btree ("user_id","key");--> statement-breakpoint
-- Server-only tables, like ai_browser_answers: RLS on with no policies, no grants to user roles.
ALTER TABLE "ai_runners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ai_runners" FROM authenticated, anon;--> statement-breakpoint
ALTER TABLE "ai_remote_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ai_remote_jobs" FROM authenticated, anon;
