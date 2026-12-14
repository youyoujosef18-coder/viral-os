import { NextResponse } from "next/server";
import { route } from "@/lib/api/handler";
import { zipJobClips } from "@/lib/services/clip-studio";

/** Download every rendered clip of a job (video, thumbnail and copy) as one ZIP. */
export const GET = route<{ id: string }>(
  async ({ user, params }) => {
    const { zip, filename } = await zipJobClips(user.id, params.id);
    return new NextResponse(Buffer.from(zip), {
      headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${filename}"`, "Content-Length": String(zip.byteLength), "Cache-Control": "private, no-store" },
    });
  },
  { rateLimit: { bucket: "clips-zip", limit: 60, windowSeconds: 3600 } },
);
