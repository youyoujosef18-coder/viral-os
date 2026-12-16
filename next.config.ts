import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
];

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  // Native/binary modules stay external to the server bundle.
  serverExternalPackages: ["sharp", "bullmq", "ioredis", "postgres", "msedge-tts", "ws"],
  // Static ffmpeg/ffprobe for Vercel (see src/lib/media-tools.ts), only in the routes that use them.
  outputFileTracingIncludes: {
    "/api/v1/analyses": ["./node_modules/@ffmpeg-installer/linux-x64/ffmpeg", "./node_modules/@ffprobe-installer/linux-x64/ffprobe"],
    "/api/v1/integrations": ["./node_modules/@ffprobe-installer/linux-x64/ffprobe"],
    "/api/v1/clips/jobs": ["./node_modules/@ffprobe-installer/linux-x64/ffprobe"],
    // Clip processing without a worker: analysis and rendering run in these functions.
    "/api/v1/clips/process": ["./node_modules/@ffmpeg-installer/linux-x64/ffmpeg", "./node_modules/@ffprobe-installer/linux-x64/ffprobe", "./public/fonts/**"],
    "/api/cron/upkeep": ["./node_modules/@ffmpeg-installer/linux-x64/ffmpeg", "./node_modules/@ffprobe-installer/linux-x64/ffprobe", "./public/fonts/**"],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
