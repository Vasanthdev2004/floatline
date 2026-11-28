"use client";

import { useEffect, useRef } from "react";
import type { Amount } from "@/lib/api";
import { cn } from "@/lib/utils";

// Numbers are set as money, not code: Geist sans, regular weight, tabular figures. In the big sizes
// the decimals and the unit drop to 0.6em in the faint grey ("20" then a small ".50 USDT"); in table
// rows only the unit is dimmed.

export type NumSize = "xl" | "lg" | "md" | "row";
const SIZE: Record<NumSize, string> = { xl: "t-num-xl", lg: "t-num-lg", md: "t-num-md", row: "tnum" };
const TONE = { ink: "text-ink", accent: "text-accent", danger: "text-danger", muted: "text-muted", faint: "text-faint" } as const;
export type Tone = keyof typeof TONE;

function split(v: string): [string, string] {
  const i = v.indexOf(".");
  return i < 0 ? [v, ""] : [v.slice(0, i), v.slice(i)];
}

/**
 * Digits that roll when they change after the first paint (live numbers). The first value renders
 * as is; afterwards only the digits that changed are new elements, and the CSS in globals.css
 * (@starting-style on .roll[data-live] .dg) rolls them in. Nothing loops.
 */
export function Roll({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    ref.current?.setAttribute("data-live", "");
  }, []);
  return (
    <span ref={ref} className="roll">
      {text.split("").map((ch, i) => (
        <span key={`${text.length - i}:${ch}`} className="dg">
          {ch}
        </span>
      ))}
    </span>
  );
}

/** An amount of USDT (or any unit). Pass the API's Amount as `a`, or a ready string as `value`. */
export function Money({
  a,
  value,
  unit = "USDT",
  size = "row",
  tone = "ink",
  live,
  className,
}: {
  a?: Amount | null;
  value?: string;
  unit?: string | null;
  size?: NumSize;
  tone?: Tone;
  live?: boolean;
  className?: string;
}) {
  const v = value ?? a?.usdt;
  if (v == null) return null;
  const [int, dec] = split(v);
  const big = size !== "row";
  const label = `${v}${unit ? ` ${unit}` : ""}`;
  return (
    <span className={cn(SIZE[size], "whitespace-nowrap", className)} title={a ? `${a.exact}${unit ? ` ${unit}` : ""}` : undefined}>
      <span className="sr-only">{label}</span>
      <span aria-hidden className={TONE[tone]}>
        {live ? <Roll text={int} /> : int}
      </span>
      {dec ? (
        <span aria-hidden className={big ? cn("text-[0.6em]", tone === "ink" ? "text-faint" : TONE[tone]) : TONE[tone]}>
          {live ? <Roll text={dec} /> : dec}
        </span>
      ) : null}
      {unit ? (
        <span aria-hidden className={cn("text-faint", big ? "ml-[0.3em] text-[0.6em]" : "ml-1 text-[0.85em]")}>
          {unit}
        </span>
      ) : null}
    </span>
  );
}

/** A rate in basis points as a percentage: "55" with a small grey "%". */
export function Pct({ bps, size = "row", tone = "ink", live, className }: { bps: number | null | undefined; size?: NumSize; tone?: Tone; live?: boolean; className?: string }) {
  if (typeof bps !== "number") return null;
  const v = (bps / 100).toFixed(bps % 100 ? 1 : 0);
  const big = size !== "row";
  return (
    <span className={cn(SIZE[size], "whitespace-nowrap", className)}>
      <span className="sr-only">{v}%</span>
      <span aria-hidden className={TONE[tone]}>
        {live ? <Roll text={v} /> : v}
      </span>
      <span aria-hidden className={cn(big ? "ml-[0.08em] text-[0.5em] text-faint" : "text-faint")}>%</span>
    </span>
  );
}

/** A plain count (jobs, holders) at a number size. */
export function Count({ n, size = "row", tone = "ink", live, className }: { n: number | null | undefined; size?: NumSize; tone?: Tone; live?: boolean; className?: string }) {
  if (typeof n !== "number") return null;
  const v = n.toLocaleString("en-US");
  return <span className={cn(SIZE[size], TONE[tone], "whitespace-nowrap", className)}>{live ? <Roll text={v} /> : v}</span>;
}
