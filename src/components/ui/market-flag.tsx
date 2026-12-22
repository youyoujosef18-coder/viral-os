import type { MarketId } from "@/lib/markets";
import { MARKETS } from "@/lib/markets";

/** A small drawn flag (Windows doesn't render flag emoji: it shows "US" / "FR" letters instead). */
export function MarketFlag({ market, className = "h-3 w-[18px]" }: { market: MarketId; className?: string }) {
  const label = MARKETS[market].label;
  if (market === "fr") {
    return (
      <svg viewBox="0 0 3 2" className={`inline-block shrink-0 rounded-[2px] align-[-1px] ${className}`} role="img" aria-label={label}>
        <rect width="1" height="2" x="0" fill="#0055A4" />
        <rect width="1" height="2" x="1" fill="#FFFFFF" />
        <rect width="1" height="2" x="2" fill="#EF4135" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 19 10" className={`inline-block shrink-0 rounded-[2px] align-[-1px] ${className}`} role="img" aria-label={label}>
      <rect width="19" height="10" fill="#FFFFFF" />
      {[0, 2, 4, 6, 8, 10, 12].map((i) => (
        <rect key={i} y={(i * 10) / 13} width="19" height={10 / 13} fill="#B22234" />
      ))}
      <rect width="7.6" height={(7 * 10) / 13} fill="#3C3B6E" />
    </svg>
  );
}
