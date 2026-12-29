-- Target market (us / fr) of a Publishing Manager bulk schedule.
ALTER TABLE "publisher_jobs" ADD COLUMN IF NOT EXISTS "market" text;--> statement-breakpoint
ALTER TABLE "publisher_jobs" DROP CONSTRAINT IF EXISTS "publisher_jobs_market_check";--> statement-breakpoint
ALTER TABLE "publisher_jobs" ADD CONSTRAINT "publisher_jobs_market_check" CHECK ("market" IS NULL OR "market" IN ('us', 'fr'));
