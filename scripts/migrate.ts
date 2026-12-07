/**
 * Applies db/bootstrap.sql (idempotent Supabase-compat objects) and then all
 * Drizzle migrations in db/migrations. Usage: npm run db:migrate
 *
 * With --if-configured (used by the Vercel build) it skips, instead of failing,
 * when DATABASE_URL isn't set, so a deploy without a database still builds.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url && process.argv.includes("--if-configured")) {
    console.warn("! DATABASE_URL is not set: skipping database migrations. Sign-in will not work until it is set.");
    return;
  }
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, { max: 1, onnotice: () => {}, prepare: process.env.DATABASE_POOLER !== "true" });
  try {
    const bootstrap = readFileSync(path.join(process.cwd(), "db/bootstrap.sql"), "utf8");
    await client.unsafe(bootstrap);
    console.log("✓ bootstrap applied");
    await migrate(drizzle(client), { migrationsFolder: path.join(process.cwd(), "db/migrations") });
    console.log("✓ migrations applied");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
