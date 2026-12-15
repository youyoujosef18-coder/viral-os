ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "xp" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "level" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ceo_state" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_apply" boolean DEFAULT false NOT NULL,
	"directives" text DEFAULT '' NOT NULL,
	"priorities" text DEFAULT '' NOT NULL,
	"last_review_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "ceo_state" ADD CONSTRAINT "ceo_state_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ceo_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"summary" text NOT NULL,
	"priorities" text DEFAULT '' NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"provider" text,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "ceo_reviews" ADD CONSTRAINT "ceo_reviews_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ceo_reviews_user_idx" ON "ceo_reviews" USING btree ("user_id","created_at");--> statement-breakpoint
-- Server-only: read and written through the API with the signed-in user's id.
ALTER TABLE "ceo_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ceo_state" FROM authenticated, anon;--> statement-breakpoint
ALTER TABLE "ceo_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "ceo_reviews" FROM authenticated, anon;
