CREATE TABLE IF NOT EXISTS "ceo_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"via" text DEFAULT 'text' NOT NULL,
	"plan" jsonb,
	"plan_status" text,
	"result" jsonb,
	"provider" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "ceo_messages" ADD CONSTRAINT "ceo_messages_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ceo_messages_user_idx" ON "ceo_messages" USING btree ("user_id","created_at");--> statement-breakpoint
-- Server-only: read and written through owner-only API routes with the signed-in user's id.
ALTER TABLE "ceo_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ceo_messages" FROM authenticated, anon;
