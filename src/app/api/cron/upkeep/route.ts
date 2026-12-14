import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { loadConfigOverrides } from "@/lib/services/config";
import { claimUpkeep, runUpkeep } from "@/lib/services/upkeep";

export const maxDuration = 300;

/**
 * Daily backstop for background work (Vercel Cron, see vercel.json), for days when nobody opens the app.
 * Vercel sends "Authorization: Bearer $CRON_SECRET" when CRON_SECRET is set; without one, only Vercel's
 * cron user agent is accepted. Upkeep is idempotent, so a stray call can't do harm.
 */
export async function GET(req: NextRequest) {
  await loadConfigOverrides();
  const secret = env().CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  const ok = secret
    ? auth.length === `Bearer ${secret}`.length && timingSafeEqual(Buffer.from(auth), Buffer.from(`Bearer ${secret}`))
    : (req.headers.get("user-agent") ?? "").startsWith("vercel-cron");
  if (!ok) return NextResponse.json({ error: { code: "forbidden", message: "Forbidden" } }, { status: 403 });
  if (!(await claimUpkeep(30))) return NextResponse.json({ ok: true, skipped: "ran recently" });
  return NextResponse.json({ ok: true, ...(await runUpkeep({ clipBudgetMs: 200_000 })) });
}
