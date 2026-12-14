import { after } from "next/server";
import { maybeRunUpkeep } from "@/lib/services/upkeep";
import { desc, isNull, sql } from "drizzle-orm";
import { route } from "@/lib/api/handler";
import { schema, withUser } from "@/lib/db/client";
import { onlineRunner } from "@/lib/services/runner";

export const GET = route(async ({ user }) => {
  // The app polls this while open: use it to keep background work moving (at most once a minute overall).
  after(maybeRunUpkeep);
  const data = await withUser(user.id, async (tx) => {
    const items = await tx.select().from(schema.notifications).orderBy(desc(schema.notifications.createdAt)).limit(50);
    const [{ unread }] = await tx.select({ unread: sql<number>`count(*)::int` }).from(schema.notifications).where(isNull(schema.notifications.readAt));
    return { items, unread };
  });
  // Whether the user's connected computer is online, so the browser can send it AI prompts.
  const runner = await onlineRunner(user.id);
  return { ...data, runner: runner ? { name: runner.name, engine: runner.engine } : null };
});
