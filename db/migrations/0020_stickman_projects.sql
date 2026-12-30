CREATE TABLE IF NOT EXISTS "stickman_projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"style" text NOT NULL,
	"engine" text NOT NULL,
	"ratio" text NOT NULL,
	"duration_seconds" integer NOT NULL,
	"language" text DEFAULT 'English' NOT NULL,
	"brief" text NOT NULL,
	"plan" jsonb NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"media_asset_id" uuid,
	"generated_by" text,
	"module_commit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stickman_projects_engine_check" CHECK ("engine" IN ('A', 'B')),
	CONSTRAINT "stickman_projects_ratio_check" CHECK ("ratio" IN ('16:9', '9:16')),
	CONSTRAINT "stickman_projects_status_check" CHECK ("status" IN ('planned', 'rendering', 'ready', 'published'))
);--> statement-breakpoint
ALTER TABLE "stickman_projects" ADD CONSTRAINT "stickman_projects_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stickman_projects" ADD CONSTRAINT "stickman_projects_media_asset_id_media_assets_id_fk" FOREIGN KEY ("media_asset_id") REFERENCES "public"."media_assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stickman_projects_user_idx" ON "stickman_projects" USING btree ("user_id","updated_at");--> statement-breakpoint
ALTER TABLE "stickman_projects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "stickman_projects" TO authenticated;--> statement-breakpoint
CREATE POLICY "stickman_projects_owner_all" ON "stickman_projects" FOR ALL TO authenticated USING ("user_id" = auth.uid()) WITH CHECK ("user_id" = auth.uid());
