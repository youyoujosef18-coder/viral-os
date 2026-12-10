import { after } from "next/server";
import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { queuePost } from "@/lib/services/publishing";
import { kickPublishing } from "@/lib/services/upkeep";

const body = z.object({ scheduledAt: z.string().datetime({ offset: true }).nullable().optional() });

export const POST = route<{ id: string }>(
  async ({ req, user, params }) => {
    const b = await parseBody(req, body);
    const res = await queuePost(user.id, params.id, { scheduledAt: b.scheduledAt ? new Date(b.scheduledAt) : null });
    // No separate worker is needed: start uploading as soon as the response is sent.
    if (!b.scheduledAt) after(kickPublishing);
    return res;
  },
  { rateLimit: { bucket: "publish", limit: 60, windowSeconds: 3600 } },
);
