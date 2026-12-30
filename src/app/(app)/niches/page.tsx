"use client";

import Link from "next/link";
import { PersonStanding, Lock } from "lucide-react";
import { Badge, PageHeader, Panel } from "@/components/ui/primitives";

/** Each niche brings its own production module. Niche 1 is stickman videos. */
const NICHES = [
  {
    n: 1,
    href: "/niches/stickman",
    name: "Stickman videos",
    summary: "Stickman, whiteboard and hand-drawn explainers and stories in 20 styles, for TikTok, Shorts, Reels and YouTube.",
    module: "stickman-video-director",
    preview: ["a1", "a3", "b1", "b9"],
  },
];

export default function NichesPage() {
  return (
    <div>
      <PageHeader title="Niches" description="Each niche is a complete production line: its styles, an AI director that follows the niche's own rules, and a path from idea to a scheduled post." />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {NICHES.map((x) => (
          <Link key={x.href} href={x.href} className="group block rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet">
            <Panel as="article" className="h-full overflow-hidden transition-colors group-hover:border-violet/40">
              <div className="grid grid-cols-4 gap-px bg-line-soft">
                {x.preview.map((p) => (
                  <img key={p} src={`/niches/stickman/${p}.jpg`} alt="" className="aspect-[4/3] w-full object-cover" />
                ))}
              </div>
              <div className="p-4">
                <div className="mb-1 flex items-center gap-2">
                  <PersonStanding className="size-4 text-violet-soft" />
                  <h2 className="text-[15px] font-semibold">Niche {x.n} · {x.name}</h2>
                </div>
                <p className="text-[13.5px] text-muted">{x.summary}</p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  <Badge tone="violet">20 styles</Badge>
                  <Badge>Module: {x.module}</Badge>
                </div>
              </div>
            </Panel>
          </Link>
        ))}
        <Panel as="div" className="flex min-h-40 flex-col items-center justify-center gap-2 border-dashed p-6 text-center">
          <Lock className="size-5 text-faint" />
          <p className="text-[13.5px] text-muted">More niches can be added here, each connected to its own module.</p>
        </Panel>
      </div>
    </div>
  );
}
