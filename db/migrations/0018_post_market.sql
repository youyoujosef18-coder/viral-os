-- Target market of a post (us / fr): its account, peak hours and caption language follow that country.
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "market" text;--> statement-breakpoint
ALTER TABLE "posts" DROP CONSTRAINT IF EXISTS "posts_market_check";--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_market_check" CHECK ("market" IS NULL OR "market" IN ('us', 'fr'));
