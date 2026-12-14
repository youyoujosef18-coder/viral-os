CREATE TABLE IF NOT EXISTS "publisher_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"plan" jsonb,
	"plan_status" text,
	"result" jsonb,
	"provider" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "publisher_messages" ADD CONSTRAINT "publisher_messages_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_messages_user_idx" ON "publisher_messages" USING btree ("user_id","created_at");--> statement-breakpoint
-- Server-only: read and written through the API with the signed-in user's id.
ALTER TABLE "publisher_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "publisher_messages" FROM authenticated, anon;
