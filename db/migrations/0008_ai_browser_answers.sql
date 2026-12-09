CREATE TABLE IF NOT EXISTS "ai_browser_answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"text" text NOT NULL,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "ai_browser_answers" ADD CONSTRAINT "ai_browser_answers_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_browser_answers_user_key" ON "ai_browser_answers" USING btree ("user_id","key");--> statement-breakpoint
-- Server-only table, like the owner console tables: RLS on with no policies, no grants to user roles.
ALTER TABLE "ai_browser_answers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ai_browser_answers" FROM authenticated, anon;
