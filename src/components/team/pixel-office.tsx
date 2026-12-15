"use client";

import * as React from "react";
import { cn } from "@/lib/client/utils";

/**
 * The AI Team as a little pixel-art office (art from Pixel Agents, see public/office/CREDITS.md).
 * Each member has a desk; they type while writing, read while the reviewer checks their work, show
 * their score when they finish, and wander to the coffee machine now and then when idle.
 * Labels and speech bubbles are HTML over the canvas so they stay sharp and readable.
 */
export type OfficeMember = { id: string; name: string; enabled: boolean; lastScore: number | null; lastApproved: boolean | null; level?: number };
export type OfficeActivity = { state: "writing" | "done" | "failed"; score?: number | null; approved?: boolean; at: number };

const TILE = 16;
const COLS = 4;
const DESK_W = 48;
const DESK_H = 32;
const ROW_H = 76;
const TOP = 48; // wall height plus a little floor
const W = 20 * TILE; // 320
const CHAR_W = 16;
const CHAR_H = 32;

const SHEETS: Record<string, string> = {
  "Head of Content Strategy": "strategist",
  "Trend Scout": "trends",
  "Script Writer": "writer",
  "Hook Doctor": "hooks",
  "SEO & Titles Specialist": "seo",
  "Repurposing Editor": "editor",
  "Analytics Analyst": "analyst",
  "Growth Engineer": "growth",
  "Publishing Manager": "publisher",
  "Clip Producer": "clipper",
};
const CYCLE = ["strategist", "trends", "writer", "hooks", "seo", "editor", "analyst", "growth"];
const FURNITURE = ["DESK_FRONT", "PC_BACK", "WOODEN_CHAIR_FRONT", "WHITEBOARD", "CLOCK", "SMALL_PAINTING", "HANGING_PLANT", "DOUBLE_BOOKSHELF", "LARGE_PLANT", "PLANT", "COFFEE", "COFFEE_TABLE", "SOFA_FRONT", "BIN", "BOOKSHELF"];

function sheetFor(name: string, i: number) {
  if (SHEETS[name]) return SHEETS[name];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return CYCLE[(h + i) % CYCLE.length];
}

type Point = { x: number; y: number };
type Walker = { path: Point[]; leg: number; t: number; returning: boolean; pause: number };

function useImages(names: string[]) {
  const [imgs, setImgs] = React.useState<Record<string, HTMLImageElement> | null>(null);
  const key = names.join("|");
  React.useEffect(() => {
    let alive = true;
    const list = key.split("|");
    Promise.all(
      list.map(
        (n) =>
          new Promise<[string, HTMLImageElement | null]>((resolve) => {
            const img = new Image();
            img.onload = () => resolve([n, img]);
            img.onerror = () => resolve([n, null]);
            img.src = n;
          }),
      ),
    ).then((pairs) => {
      if (!alive) return;
      const out: Record<string, HTMLImageElement> = {};
      for (const [n, img] of pairs) if (img) out[n] = img;
      setImgs(out);
    });
    return () => {
      alive = false;
    };
  }, [key]);
  return imgs;
}

export function PixelOffice({
  members,
  activity,
  computer,
  computerBusy,
  onSelect,
  ceo = false,
}: {
  /** Show the CEO (Claude) standing at the front of the office. */
  ceo?: boolean;
  members: OfficeMember[];
  activity: Record<string, OfficeActivity>;
  computer: { name: string; engine: string | null } | null;
  computerBusy: boolean;
  onSelect: (id: string) => void;
}) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const wrapRef = React.useRef<HTMLDivElement>(null);
  const rows = Math.max(1, Math.ceil(members.length / COLS));
  const H = TOP + rows * ROW_H + 40;
  const sheets = React.useMemo(() => members.map((m, i) => sheetFor(m.name, i)), [members]);
  const srcs = React.useMemo(
    () => [...new Set([...sheets.map((s) => `/office/characters/${s}.png`), "/office/characters/runner.png", "/office/characters/ceo.png", "/office/floor.png", ...FURNITURE.map((f) => `/office/furniture/${f}.png`)])],
    [sheets],
  );
  const imgs = useImages(srcs);
  const reduced = React.useSyncExternalStore(
    (cb) => {
      const q = window.matchMedia("(prefers-reduced-motion: reduce)");
      q.addEventListener("change", cb);
      return () => q.removeEventListener("change", cb);
    },
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    () => true,
  );

  // Desk positions (top-left of the desk) for each member.
  const desks = React.useMemo(
    () =>
      members.map((_, i) => {
        const row = Math.floor(i / COLS);
        const col = i % COLS;
        return { x: 16 + col * 72, y: TOP + 28 + row * ROW_H };
      }),
    [members],
  );
  const coffee: Point = { x: W - 34, y: TOP + 6 };
  const seatOf = (i: number): Point => ({ x: desks[i].x + 16, y: desks[i].y - 18 });

  const walkers = React.useRef<Record<string, Walker>>({});
  const live = React.useRef({ activity, members, computerBusy, computer: !!computer, ceo });
  React.useEffect(() => {
    live.current = { activity, members, computerBusy, computer: !!computer, ceo };
    // Anyone who starts working goes straight back to their desk.
    for (const m of members) if (activity[m.id]?.state === "writing") delete walkers.current[m.id];
  }, [activity, members, computerBusy, computer, ceo]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !imgs) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let last = performance.now();
    let frame = 0;
    let acc = 0;
    let visible = true;
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
    });
    io.observe(canvas);

    const img = (n: string) => imgs[n.startsWith("/") ? n : `/office/furniture/${n}.png`];
    const put = (n: string, x: number, y: number) => {
      const i = img(n);
      if (i) ctx.drawImage(i, Math.round(x), Math.round(y));
    };
    const drawChar = (sheet: string, dir: "down" | "up" | "right" | "left", f: number, x: number, y: number, alpha = 1) => {
      const i = imgs[`/office/characters/${sheet}.png`];
      if (!i) return;
      const row = dir === "down" ? 0 : dir === "up" ? 1 : 2;
      ctx.save();
      ctx.globalAlpha = alpha;
      if (dir === "left") {
        ctx.translate(Math.round(x) + CHAR_W, Math.round(y));
        ctx.scale(-1, 1);
        ctx.drawImage(i, f * CHAR_W, row * CHAR_H, CHAR_W, CHAR_H, 0, 0, CHAR_W, CHAR_H);
      } else {
        ctx.drawImage(i, f * CHAR_W, row * CHAR_H, CHAR_W, CHAR_H, Math.round(x), Math.round(y), CHAR_W, CHAR_H);
      }
      ctx.restore();
    };

    const drawRoom = () => {
      const floor = imgs["/office/floor.png"];
      if (floor) {
        const pat = ctx.createPattern(floor, "repeat");
        if (pat) {
          ctx.fillStyle = pat;
          ctx.fillRect(0, 0, W, H);
        }
      } else {
        ctx.fillStyle = "#b0845c";
        ctx.fillRect(0, 0, W, H);
      }
      // Back wall: face, skirting, top trim.
      ctx.fillStyle = "#3a3452";
      ctx.fillRect(0, 0, W, TOP - 10);
      ctx.fillStyle = "#2a2540";
      ctx.fillRect(0, 0, W, 4);
      ctx.fillStyle = "#4b4468";
      ctx.fillRect(0, TOP - 14, W, 4);
      ctx.fillStyle = "#231f36";
      ctx.fillRect(0, TOP - 10, W, 2);
      put("WHITEBOARD", 20, 2);
      put("CLOCK", 76, 2);
      put("SMALL_PAINTING", 120, 2);
      put("HANGING_PLANT", 168, 0);
      put("DOUBLE_BOOKSHELF", 200, TOP - 34);
      put("BOOKSHELF", 236, TOP - 18);
      put("LARGE_PLANT", W - 32, TOP - 40);
      put("COFFEE", coffee.x, coffee.y);
      put("PLANT", 2, TOP - 8);
      // Lounge along the bottom.
      const ly = H - 28;
      put("SOFA_FRONT", 16, ly);
      put("COFFEE_TABLE", 52, ly - 12);
      put("BIN", W - 20, ly + 2);
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (!visible || document.hidden) {
        last = now;
        return;
      }
      const dt = Math.min(100, now - last);
      last = now;
      acc += dt;
      if (acc >= 160) {
        frame++;
        acc = 0;
      }
      const { activity: act, members: ms, computerBusy: busy } = live.current;

      // Idle members sometimes fetch a coffee (not with reduced motion, never while working).
      if (!reduced) {
        ms.forEach((m, i) => {
          if (!m.enabled || act[m.id]?.state === "writing" || walkers.current[m.id] || !desks[i]) return;
          if (Math.random() < dt / 45_000) {
            const seat = seatOf(i);
            const aisleX = desks[i].x + DESK_W + 4;
            const corridorY = desks[i].y - 30;
            walkers.current[m.id] = { path: [seat, { x: aisleX, y: seat.y }, { x: aisleX, y: corridorY }, { x: coffee.x - 14, y: corridorY }, { x: coffee.x - 14, y: coffee.y - 10 }], leg: 0, t: 0, returning: false, pause: 0 };
          }
        });
      }
      for (const [id, w] of Object.entries(walkers.current)) {
        if (w.pause > 0) {
          w.pause -= dt;
          continue;
        }
        const a = w.path[w.leg];
        const b = w.path[w.leg + 1];
        if (!b) {
          if (!w.returning) {
            w.returning = true;
            w.path = [...w.path].reverse();
            w.leg = 0;
            w.t = 0;
            w.pause = 2500 + Math.random() * 3000;
          } else delete walkers.current[id];
          continue;
        }
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        w.t += (dt * 0.035) / len;
        if (w.t >= 1) {
          w.leg++;
          w.t = 0;
        }
      }

      ctx.clearRect(0, 0, W, H);
      drawRoom();

      // Desks, back to front, each with its chair, member and computer.
      ms.forEach((m, i) => {
        const d = desks[i];
        if (!d) return;
        const sheet = sheets[i];
        const a = act[m.id];
        const w = walkers.current[m.id];
        put("WOODEN_CHAIR_FRONT", d.x + 16, d.y - 22);
        if (m.enabled && !w) {
          const seat = seatOf(i);
          // Writing: type; reviewing would read, but one "working" state reads best as typing.
          const f = a?.state === "writing" ? (reduced ? 3 : 3 + (frame % 2)) : 7;
          drawChar(sheet, "down", f, seat.x, seat.y);
        }
        put("DESK_FRONT", d.x, d.y);
        put("PC_BACK", d.x + 30, d.y - 14);
      });

      // Walking members, drawn on top.
      ms.forEach((m, i) => {
        const w = walkers.current[m.id];
        if (!w || !sheets[i]) return;
        const a = w.path[w.leg];
        const b = w.path[w.leg + 1] ?? a;
        const x = a.x + (b.x - a.x) * w.t;
        const y = a.y + (b.y - a.y) * w.t;
        const dir = w.pause > 0 ? "up" : Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? (b.x > a.x ? "right" : "left") : b.y > a.y ? "down" : "up";
        const f = w.pause > 0 ? 7 : [0, 1, 2, 1][frame % 4];
        drawChar(sheets[i], dir, f, x, y);
      });

      // The user's own computer, by the bookshelf, when the runner is online.
      if (live.current.computer) {
        drawChar("runner", "down", busy ? (reduced ? 3 : 3 + (frame % 2)) : 7, 214, TOP - 18);
      }
      // The CEO watches over the floor from the front-left, facing the team.
      if (live.current.ceo) drawChar("ceo", "down", reduced ? 7 : [7, 7, 7, 1][Math.floor(frame / 8) % 4], 12, TOP - 18);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imgs, H, sheets, desks, reduced]);

  const pct = (v: number, of: number) => `${(v / of) * 100}%`;
  return (
    <div ref={wrapRef} className="relative w-full max-w-[640px] overflow-hidden rounded-md border border-line-soft bg-[#231f36] 2xl:max-w-[960px]" style={{ aspectRatio: `${W} / ${H}` }}>
      <canvas ref={canvasRef} width={W} height={H} className="absolute inset-0 size-full" style={{ imageRendering: "pixelated" }} aria-hidden />
      {members.map((m, i) => {
        const d = desks[i];
        if (!d) return null;
        const a = activity[m.id];
        const bubble =
          a?.state === "writing" ? "Working…" : a?.state === "failed" ? "Couldn't finish" : a?.state === "done" ? (a.score != null ? `${a.score}/10${a.approved ? " ✓" : ""}` : "Done") : !m.enabled ? "Paused" : null;
        return (
          <React.Fragment key={m.id}>
            {bubble && (
              <span
                className={cn(
                  "pointer-events-none absolute -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-sm border px-1.5 py-0.5 text-[11px] font-medium leading-none shadow-sm",
                  a?.state === "writing" ? "border-violet/40 bg-ink text-violet-soft" : a?.state === "failed" ? "border-danger/40 bg-ink text-danger" : a?.state === "done" ? (a.approved ? "border-success/40 bg-ink text-success" : "border-warning/40 bg-ink text-warning") : "border-line bg-ink text-muted",
                )}
                style={{ left: pct(d.x + 24, W), top: pct(d.y - 20, H) }}
              >
                {bubble}
              </span>
            )}
            <button
              type="button"
              onClick={() => onSelect(m.id)}
              className="absolute -translate-x-1/2 truncate rounded-sm bg-ink/80 px-1 text-[10.5px] leading-[1.35] text-fg hover:bg-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet"
              style={{ left: pct(d.x + 24, W), top: pct(d.y + DESK_H + 1, H), maxWidth: pct(70, W) }}
              title={`${m.name}: open their runs`}
            >
              {m.name}
              {m.level && m.level > 1 ? <span className="ml-1 font-semibold text-amber-400">Lv{m.level}</span> : null}
            </button>
          </React.Fragment>
        );
      })}
      {ceo && (
        <a href="/ceo" className="absolute -translate-x-1/2 whitespace-nowrap rounded-sm bg-ink/80 px-1 text-[10.5px] font-semibold leading-[1.35] text-amber-400 hover:bg-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet" style={{ left: pct(20, W), top: pct(TOP + 15, H) }} title="Claude, the CEO: open the CEO office">
          CEO
        </a>
      )}
      {computer && (
        <span className="pointer-events-none absolute -translate-x-1/2 whitespace-nowrap rounded-sm bg-ink/80 px-1 text-[10.5px] leading-[1.35] text-cyan" style={{ left: pct(222, W), top: pct(TOP + 15, H) }}>
          {computerBusy ? "Your computer: writing…" : "Your computer"}
        </span>
      )}
    </div>
  );
}
