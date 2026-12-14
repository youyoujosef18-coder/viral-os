import { NextResponse, type NextRequest } from "next/server";
import { loadConfigOverrides } from "@/lib/services/config";
import { handleOpenShortsWebhook } from "@/lib/clipping/engines/openshorts";

export const maxDuration = 300;

/**
 * Completion webhook from an OpenShorts instance. No session: the request is authenticated by the
 * HMAC signature made with the per-job secret VIRAL OS gave OpenShorts when it started the job.
 */
export async function POST(req: NextRequest) {
  await loadConfigOverrides();
  const jobId = req.nextUrl.searchParams.get("job") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "bad job" }, { status: 400 });
  const raw = await req.text();
  if (raw.length > 2_000_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  const r = await handleOpenShortsWebhook(jobId, raw, req.headers.get("x-openshorts-signature"));
  return NextResponse.json({ message: r.message }, { status: r.status });
}
