import { cn } from "@/lib/utils";

// A wallet's face: a 5x5 mirrored pixel mark drawn from the address itself, so the same address looks
// the same on every page and two addresses are told apart at a glance. Decorative only: the name and
// the short address next to it carry the meaning, so it is hidden from screen readers.

// Tints that sit on the dark tile without competing with the brand yellow or the status colours:
// muted, and none in the coral, red or bright green that would read as a loss or a gain.
const TINTS = ["#5aa9e6", "#a99bd6", "#9fb0c3", "#6cbfb7", "#c49ab4", "#c9b27c", "#9cb88e", "#b7c2ff"];

function hash(s: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // A final mix, so the low bits (which pick the tint) differ between similar addresses.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The tint and the lit cells (x, y in a 5x5 grid) of an address's mark. */
export function identicon(address: string | null | undefined): { tint: string; cells: [number, number][] } {
  const s = (address || "").toLowerCase();
  const tint = s ? TINTS[(hash(s, 2166136261) >>> 5) % TINTS.length] : "#7f8894";
  const bits = hash(s, 0x9e3779b1);
  const cells: [number, number][] = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((bits >> (y * 3 + x)) & 1) {
        cells.push([x, y]);
        if (x < 2) cells.push([4 - x, y]);
      }
    }
  }
  return { tint, cells };
}

export function Identicon({ address, size = 20, className }: { address: string | null | undefined; size?: number; className?: string }) {
  const { tint, cells } = identicon(address);
  return (
    <svg
      aria-hidden
      viewBox="-1 -1 7 7"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={cn("shrink-0 rounded-[4px] bg-[var(--face)]", className)}
    >
      {cells.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={tint} />
      ))}
    </svg>
  );
}
