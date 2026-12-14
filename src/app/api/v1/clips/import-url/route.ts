import { z } from "zod";
import { parseBody, route } from "@/lib/api/handler";
import { importVideoFromUrl } from "@/lib/services/clip-studio";

/** Import a video into the media library from a direct link to a file (SSRF-checked). */
export const POST = route(
  async ({ req, user }) => {
    const { url, folder } = await parseBody(req, z.object({ url: z.string().trim().min(8).max(2000), folder: z.string().trim().max(80).optional() }));
    return importVideoFromUrl(user.id, url, { folder });
  },
  { rateLimit: { bucket: "clips-import", limit: 30, windowSeconds: 3600 } },
);
