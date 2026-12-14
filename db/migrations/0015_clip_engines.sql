ALTER TABLE "clip_jobs" ADD COLUMN IF NOT EXISTS "engine" text DEFAULT 'native' NOT NULL;--> statement-breakpoint
ALTER TABLE "clip_jobs" ADD COLUMN IF NOT EXISTS "engine_ref" jsonb;--> statement-breakpoint
UPDATE "clip_jobs" SET "engine" = 'youtube' WHERE "source_type" = 'youtube';
