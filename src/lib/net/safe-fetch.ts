import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { badRequest } from "../api/errors";

/**
 * Fetching URLs that users (or other services) hand us, without letting them point the server at its
 * own network (SSRF): only http(s), only public IP addresses (checked after DNS, and again on every
 * redirect), no credentials in the URL, a size cap and a time limit.
 */

/** True for loopback, private, link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8");
  }
  return true;
}

type Resolver = (host: string) => Promise<string[]>;
let resolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);
export function setResolverForTests(r: Resolver | null) {
  resolver = r ?? (async (host) => (await lookup(host, { all: true, verbatim: true })).map((x) => x.address));
}

export async function assertPublicUrl(raw: string, opts: { allowHttpHost?: string | null } = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest("That isn't a valid link.");
  }
  const httpAllowed = url.protocol === "http:" && !!opts.allowHttpHost && url.host === opts.allowHttpHost;
  if (url.protocol !== "https:" && !httpAllowed) throw badRequest("Only https:// links are supported.");
  if (url.username || url.password) throw badRequest("Links with a username or password aren't allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw badRequest("That link points to a private network address.");
  const addrs = isIP(host) ? [host] : await resolver(host).catch(() => []);
  if (!addrs.length) throw badRequest(`Couldn't find the server "${host}".`);
  if (addrs.some(isPrivateAddress)) throw badRequest("That link points to a private network address.");
  return url;
}

export type FetchFileResult = { bytes: number; contentType: string; filename: string; finalUrl: string };

type FetchLike = typeof fetch;
let fetchImpl: FetchLike = (...a) => fetch(...a);
export function setSafeFetchForTests(f: FetchLike | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

/** Download a public URL to `dest`, following up to 3 redirects (each one re-checked). */
export async function downloadPublicFile(raw: string, dest: string, opts: { maxBytes: number; timeoutMs?: number; headers?: Record<string, string>; allowHttpHost?: string | null; accept?: (contentType: string) => boolean }): Promise<FetchFileResult> {
  let current = raw;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 120_000);
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const url = await assertPublicUrl(current, { allowHttpHost: opts.allowHttpHost });
      const res = await fetchImpl(url, { redirect: "manual", signal: controller.signal, headers: { "User-Agent": "VIRAL-OS-ClipStudio/1.0", ...(opts.headers ?? {}) } });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw badRequest("The link redirected without a destination.");
        current = new URL(loc, url).toString();
        continue;
      }
      if (!res.ok || !res.body) throw badRequest(`The server answered ${res.status} for that link.`);
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (opts.accept && !opts.accept(type)) throw badRequest(`That link isn't a video file (it's ${type || "an unknown type"}). Use a direct link to an .mp4, .mov or .webm file.`);
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > opts.maxBytes) throw badRequest(`That file is ${(declared / 1048576).toFixed(0)} MB; the limit is ${(opts.maxBytes / 1048576).toFixed(0)} MB.`);
      let bytes = 0;
      const cap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > opts.maxBytes) cb(badRequest(`That file is larger than ${(opts.maxBytes / 1048576).toFixed(0)} MB.`));
          else cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), cap, createWriteStream(dest));
      const cd = res.headers.get("content-disposition") ?? "";
      const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd)?.[1];
      const fromPath = decodeURIComponent(url.pathname.split("/").pop() || "");
      return { bytes, contentType: type, filename: (named || fromPath || "video.mp4").slice(0, 200), finalUrl: url.toString() };
    }
    throw badRequest("The link redirected too many times.");
  } catch (err) {
    if ((err as Error).name === "AbortError") throw badRequest("Downloading the file took too long.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
