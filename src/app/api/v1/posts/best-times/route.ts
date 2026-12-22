import { route } from "@/lib/api/handler";
import { marketBestTimes } from "@/lib/services/market-posting";

/** GET ?market=us|fr&connections=id,id&count=6 → the next peak posting times in that country. */
export const GET = route(async ({ req, user }) => {
  const sp = new URL(req.url).searchParams;
  return marketBestTimes(user.id, Object.fromEntries(sp.entries()));
});
