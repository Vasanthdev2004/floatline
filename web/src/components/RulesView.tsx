"use client";

import {
  BadgeCheck,
  Ban,
  Check,
  CircleDollarSign,
  Gavel,
  Hourglass,
  KeyRound,
  Lock,
  Pause,
  RotateCcw,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { Amount, LimitedBy, Meta, Problem, Rules, Stats } from "@/lib/api";
import { ago, amountFromWei, short, useApi, useNow, when } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Copy, Ext, Leader, Micro, Money, Panel, Waiting, useHealth } from "@/components/ds";
import { ClaimClock, PostingAdvice } from "./ClaimClock";

// /rules: what JobVault, the one Floatline contract, enforces. The contract card leads: its address,
// whether it takes new jobs, what a job can cost and the money it holds now, all read from
// /api/rules. Then each rule as a picture drawn from the contract's own constants: the cap on one
// job, how an Agent ID's rate and limit move, when a settlement is credited, the limits on asking
// and releasing, who signs each exit, what the Safe can and cannot do, and what a pause stops.
// Worked examples carry an "Example" tag; every live figure comes from the API. While the API does
// not answer, the rules are drawn from the constants in JobVault's source and the page says so.
// The policies follow on the page itself (app/(app)/rules/page.tsx).

// ---------------------------------------------------------------- the constants

type Consts = {
  perId: Rules["perId"];
  negotiation: Rules["negotiation"];
  job: Pick<Rules["jobVault"], "jobPrice" | "deadlineDelaySeconds" | "reviewPeriodSeconds" | "adminTransferDelaySeconds" | "maxActiveClaims" | "claimStartGraceSeconds">;
};

const amt = (cents: number) => amountFromWei(BigInt(cents) * 10n ** 16n);

/**
 * The constants in contracts/src/JobVault.sol, for when the API cannot be read. They are fixed in the
 * bytecode. The one value the Safe sets, the highest job price, is the planned launch value.
 */
const SOURCE: Consts = {
  perId: {
    starterLimit: amt(180),
    limitStep: amt(50),
    maxLimit: amt(1000),
    minAdvance: amt(10),
    minCreditPrincipal: amt(100),
    pairCreditCap: 1,
    maxCreditsGranted: 3,
    startingRateBps: 5000,
    stepBps: 500,
    penaltyBps: 1500,
    floorBps: 3000,
    capBps: 8500,
  },
  negotiation: {
    maxAsks: 3,
    minReleaseBps: 2500,
    minAdvance: amt(10),
    releasesPerJob: 1,
    operatorCanWithdraw: true,
    withdraw:
      "The operator can withdraw its own open ask (withdrawAsk) while the job is Funded or InProgress, also after the deadline. No money moves, and the withdrawn ask still counts toward the 3 asks a job allows.",
  },
  job: {
    jobPrice: { min: amt(200), max: amt(500), hardCeiling: amt(2000) },
    deadlineDelaySeconds: { min: 3600, max: 604800 },
    reviewPeriodSeconds: 259200,
    adminTransferDelaySeconds: 172800,
    maxActiveClaims: 1,
    claimStartGraceSeconds: 3600,
  },
};

const constsOf = (r: Rules): Consts => ({ perId: r.perId, negotiation: r.negotiation, job: r.jobVault });

type PerId = Rules["perId"];
const wei = (a: Amount) => {
  try {
    return BigInt(a.wei);
  } catch {
    return 0n;
  }
};
const usd = (cents: number) => BigInt(cents) * 10n ** 16n;
const num = (w: bigint) => Number(w) / 1e18;
const minW = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const maxW = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));
const A = amountFromWei;
/** An amount to two decimals, or in full where rounding would hide a threshold (spec 19, A10). */
const show = (a: Amount) => (/\.\d{3,}/.test(a.exact) ? a.exact : a.usdt);

/** JobVault.advanceRate (spec 19, A4): growth is clamped first, then each penalty comes off, down to the floor. */
function rateOf(p: PerId, credits: number, penalties: number) {
  const grown = Math.min(p.capBps, p.startingRateBps + p.stepBps * credits);
  return Math.max(p.floorBps, grown - p.penaltyBps * penalties);
}
/** JobVault.idLimit: one step per credited settlement up to the highest limit. It never falls. */
const limitOf = (p: PerId, credits: number) => minW(wei(p.starterLimit) + wei(p.limitStep) * BigInt(credits), wei(p.maxLimit));
/** Credited settlements after which the rate stops growing. */
const rateTopAt = (p: PerId) => Math.max(0, Math.ceil((p.capBps - p.startingRateBps) / Math.max(1, p.stepBps)));
/** Credited settlements after which the limit stops growing. */
function limitTopAt(p: PerId) {
  const step = wei(p.limitStep);
  const gap = wei(p.maxLimit) - wei(p.starterLimit);
  return step > 0n && gap > 0n ? Number((gap + step - 1n) / step) : 0;
}
/** A release can be from max(minAdvance, ceil(ask × minReleaseBps)) up to the ask (spec 19, A5). */
const minReleaseOf = (n: Consts["negotiation"], ask: bigint) => maxW(wei(n.minAdvance), (ask * BigInt(n.minReleaseBps) + 9999n) / 10000n);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const points = (bps: number) => `${bps / 100} points`;
const pctOf = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const cap1 = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
function duration(s: number) {
  if (s % 86400 === 0) return plural(s / 86400, "day");
  if (s % 3600 === 0) return plural(s / 3600, "hour");
  return plural(Math.round(s / 60), "minute");
}

// ---------------------------------------------------------------- small parts

/** Chains with no public explorer: the API still builds bscscan.com links there, and they would open a stranger's account. */
const LOCAL_CHAINS = new Set([31337, 1337]);

/** Explorer links only when the API reads a public chain; on the local devnet every ↗ is left out. */
function useExplorer() {
  const h = useHealth();
  const on = !!h && !LOCAL_CHAINS.has(h.chainId);
  return (url: string | null | undefined) => (on && url ? url : null);
}

/** The explorer link of another address, built the same way the API built JobVault's own. */
const addressUrl = (from: string | null | undefined, address: string) => (from ? from.replace(/[^/]+$/, address) : null);

/** A shortened address with copy and the explorer link, each named after what it points at. Never wraps. */
function Addr({ value, href, name, className }: { value: string; href: string | null; name: string; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap", className)}>
      <span className="t-mono mr-1 text-muted" title={value}>
        {short(value)}
      </span>
      <Copy text={value} label={`Copy ${name} address`} />
      <Ext href={href} label={`Open ${name} on BscScan`} />
    </span>
  );
}

function syncedIso(meta: Meta): string | null {
  const t = meta.lastSyncAt;
  return typeof t === "number" ? new Date(t < 1e12 ? t * 1000 : t).toISOString() : null;
}

/** "Read from JobVault · synced 12s ago". Ticks on its own so the page does not. */
function Synced({ meta }: { meta: Meta }) {
  const now = useNow(5000);
  const rel = ago(syncedIso(meta), now);
  return (
    <p className="t-small text-faint" title={meta.indexedThrough != null ? `Indexed through block ${meta.indexedThrough}` : undefined}>
      Read from JobVault{rel ? ` · synced ${rel}` : ""}
    </p>
  );
}

/** A section of the page: a 28px title, one line on what it shows, and a quiet note on the right. */
function Head({ id, title, lead, note, className }: { id: string; title: ReactNode; lead?: ReactNode; note?: ReactNode; className?: string }) {
  return (
    <header className={cn("grid gap-x-6 gap-y-2 md:grid-cols-12 md:items-end", className)}>
      <div className="md:col-span-8">
        <h2 id={id} className="text-[24px] font-medium leading-[1.2] tracking-[-0.015em] text-ink md:text-[28px]">
          {title}
        </h2>
        {lead ? <p className="t-body mt-2 max-w-[640px] text-muted">{lead}</p> : null}
      </div>
      {note ? <div className="t-small text-faint md:col-span-4 md:text-right">{note}</div> : null}
    </header>
  );
}

/** Who sets a value, or that a figure is a worked example and not a record. */
function Tag({ children }: { children: ReactNode }) {
  return <span className="t-micro inline-flex h-6 shrink-0 items-center rounded-tag border border-line px-1.5 text-faint">{children}</span>;
}

/** A formula as the contract states it, in mono, on the raised ground. */
function Formula({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("t-mono rounded-ctl bg-raised px-3 py-2.5 text-[12px] leading-[1.6] text-muted", className)}>{children}</p>;
}

/** A small mono chip naming a contract function. */
function Fn({ children, off }: { children: ReactNode; off?: boolean }) {
  return (
    <span className={cn("t-mono inline-flex h-7 items-center rounded-tag border px-2 text-[12px]", off ? "border-line text-faint line-through decoration-line-strong" : "border-line-strong text-ink")}>
      {children}
    </span>
  );
}

/** One whole split into parts by width, with a 2px gap between them. */
function Split({ parts, label, thick }: { parts: { key: string; value: number; cls?: string; style?: React.CSSProperties }[]; label: string; thick?: boolean }) {
  const shown = parts.filter((p) => p.value > 0);
  return (
    <div role="img" aria-label={label} className={cn("bar-grow flex gap-0.5 overflow-hidden rounded-full", thick ? "h-3" : "h-2")}>
      {shown.length ? (
        shown.map((p) => <span key={p.key} className={cn("h-full", p.cls)} style={{ flexGrow: p.value, flexBasis: 0, minWidth: 4, ...p.style }} />)
      ) : (
        <span className="h-full flex-1 bg-raised-2" />
      )}
    </div>
  );
}

const LOSS_HATCH: React.CSSProperties = {
  backgroundImage: "repeating-linear-gradient(135deg, var(--color-danger) 0 2px, transparent 2px 5px)",
  boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--color-danger) 45%, transparent)",
};

function Key({ swatch, style, label, children }: { swatch?: string; style?: React.CSSProperties; label: ReactNode; children?: ReactNode }) {
  return (
    <li className="t-small flex items-center gap-2 py-1">
      <span aria-hidden className={cn("size-2.5 shrink-0 rounded-[3px]", swatch)} style={style} />
      <span className="text-muted">{label}</span>
      {children ? <span className="ml-auto whitespace-nowrap pl-3">{children}</span> : null}
    </li>
  );
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** A segmented control: a row of choices, one pressed. */
function Choice<T extends string | number>({ label, options, value, onChange, className }: { label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; className?: string }) {
  return (
    <div role="group" aria-label={label} className={cn("inline-flex flex-wrap gap-0.5 rounded-ctl border border-line p-0.5", className)}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            "t-small h-8 whitespace-nowrap rounded-tag px-2.5 transition-colors duration-150 pointer-coarse:h-11",
            o.value === value ? "bg-raised text-ink" : "text-faint hover:text-ink",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- a step chart, drawn from a formula

type Tick = { v: number; label: string };

/**
 * A value that moves in whole steps (one per credited settlement), drawn as a step line with a dot
 * on each step. An optional faint dashed line is the same formula with nothing taken off, to compare.
 * Pointing at the chart, or the arrow keys when it has focus, reads out one step.
 */
function StepChart({
  label,
  xMax,
  main,
  ghost,
  yMin,
  yMax,
  yTicks,
  tip,
}: {
  label: string;
  xMax: number;
  main: number[];
  ghost?: number[] | null;
  yMin: number;
  yMax: number;
  yTicks: Tick[];
  tip: (i: number) => { title: string; value: string };
}) {
  const [box, w] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const H = 232;
  const M = { t: 14, r: 14, b: 28, l: 46 };
  const pw = Math.max(1, w - M.l - M.r);
  const ph = H - M.t - M.b;
  const X = (i: number) => M.l + (i / Math.max(1, xMax)) * pw;
  const Y = (v: number) => M.t + ph - ((v - yMin) / (yMax - yMin || 1)) * ph;
  const f = (n: number) => n.toFixed(1);
  const path = (vals: number[]) => vals.reduce((d, v, i) => (i ? `${d}H${f(X(i))}V${f(Y(v))}` : `M${f(X(0))} ${f(Y(v))}`), "");
  const base = M.t + ph;
  const line = path(main);
  const area = `${line}V${f(base)}H${f(X(0))}Z`;
  const stepPx = pw / Math.max(1, xMax);
  const every = stepPx >= 26 ? 1 : stepPx >= 13 ? 2 : 5;
  const xTicks = Array.from({ length: xMax + 1 }, (_, i) => i).filter((i) => i % every === 0 && (i === xMax || xMax - i >= every / 2 || every === 1));
  if (xTicks[xTicks.length - 1] !== xMax) xTicks.push(xMax);
  const t = active != null ? tip(active) : null;

  const pick = (e: ReactPointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * w;
    setActive(Math.max(0, Math.min(xMax, Math.round(((px - M.l) / pw) * xMax))));
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = active ?? 0;
    const to =
      e.key === "ArrowRight" ? Math.min(xMax, at + 1) : e.key === "ArrowLeft" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : e.key === "End" ? xMax : e.key === "Escape" ? null : -1;
    if (to === -1) return;
    e.preventDefault();
    setActive(to);
  };

  return (
    <div
      ref={box}
      role="group"
      aria-roledescription="chart"
      aria-label={`${label} Use the arrow keys to read each step.`}
      tabIndex={0}
      onKeyDown={key}
      onFocus={() => setActive((a) => a ?? 0)}
      onBlur={() => setActive(null)}
      className="relative rounded-ctl outline-offset-4"
      style={{ height: H }}
    >
      {w ? (
        <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} className="block touch-pan-y select-none overflow-visible" aria-hidden onPointerMove={pick} onPointerLeave={() => setActive(null)}>
          {yTicks.map((tk) => (
            <g key={tk.v}>
              <line x1={M.l} x2={M.l + pw} y1={Y(tk.v)} y2={Y(tk.v)} className="stroke-line" />
              <text x={M.l - 8} y={Y(tk.v) + 4} textAnchor="end" className="tnum fill-faint text-[11px]">
                {tk.label}
              </text>
            </g>
          ))}
          <line x1={M.l} x2={M.l + pw} y1={base} y2={base} className="stroke-line-strong" />
          {xTicks.map((i) => (
            <g key={i}>
              <line x1={X(i)} x2={X(i)} y1={base} y2={base + 4} className="stroke-line-strong" />
              <text x={X(i)} y={base + 18} textAnchor="middle" className="tnum fill-faint text-[11px]">
                {i}
              </text>
            </g>
          ))}
          {ghost ? <path d={path(ghost)} fill="none" style={{ stroke: "var(--color-faint)" }} strokeWidth={1.5} strokeDasharray="4 4" /> : null}
          <path d={area} style={{ fill: "var(--color-accent)" }} opacity={0.1} />
          <path d={line} fill="none" style={{ stroke: "var(--accent-fg)" }} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {stepPx >= 9
            ? main.map((v, i) => <circle key={i} cx={X(i)} cy={Y(v)} r={3.5} style={{ fill: "var(--color-accent)", stroke: "var(--color-surface)" }} strokeWidth={2} />)
            : null}
          {active != null ? (
            <g pointerEvents="none">
              <line x1={X(active)} x2={X(active)} y1={M.t - 6} y2={base} className="stroke-line-strong" />
              <circle cx={X(active)} cy={Y(main[active])} r={5} style={{ fill: "var(--color-accent)", stroke: "var(--color-surface)" }} strokeWidth={2} />
            </g>
          ) : null}
          <rect x={M.l} y={0} width={pw} height={base} fill="transparent" className="cursor-crosshair" />
        </svg>
      ) : null}
      {t && active != null && w ? (
        <div
          className="pointer-events-none absolute top-0 rounded-[8px] border border-line bg-surface px-3 py-2 shadow-lg"
          style={{ left: X(active), transform: X(active) > w * 0.6 ? "translateX(calc(-100% - 10px))" : "translateX(10px)" }}
        >
          <p className="t-micro whitespace-nowrap text-faint">{t.title}</p>
          <p className="t-small mt-1 whitespace-nowrap text-ink">{t.value}</p>
        </div>
      ) : null}
      <p aria-live="polite" className="sr-only">
        {t ? `${t.title}: ${t.value}` : ""}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- JobVault now

function OpenState({ paused }: { paused: boolean }) {
  return (
    <span className="t-small inline-flex items-center gap-2 whitespace-nowrap text-muted">
      <Switch on={!paused} />
      New jobs and early payments <span className={paused ? "text-danger" : "text-ink"}>{paused ? "paused" : "open"}</span>
    </span>
  );
}

/** A switch drawn in its position. It only shows the state; nothing here can change it. */
function Switch({ on, className }: { on: boolean; className?: string }) {
  return (
    <span aria-hidden className={cn("relative inline-block h-[18px] w-8 shrink-0 rounded-full border", on ? "border-transparent bg-accent" : "border-line-strong bg-raised-2", className)}>
      <span className={cn("absolute top-1/2 size-3 -translate-y-1/2 rounded-full transition-[left] duration-200", on ? "left-[16px] bg-accent-ink" : "left-[2px] bg-faint")} />
    </span>
  );
}

/** What a job can cost: the band the Safe has set inside the bytecode's bounds, on a 0-to-ceiling track. */
function PriceTrack({ price, planned }: { price: Rules["jobVault"]["jobPrice"]; planned?: boolean }) {
  const ceil = num(wei(price.hardCeiling)) || 1;
  const lo = num(wei(price.min)) / ceil;
  const hi = num(wei(price.max)) / ceil;
  const at = (k: number) => `${(k * 100).toFixed(2)}%`;
  return (
    <div>
      <div
        role="img"
        aria-label={`A job's price can be from ${price.min.usdt} to ${price.max.usdt} USDT${planned ? " at launch" : " now"}. The Safe can move the top up to ${price.hardCeiling.usdt} USDT, the ceiling in the bytecode, and no further.`}
        className="relative h-3 rounded-full bg-raised"
      >
        <span className="calc-ceiling absolute inset-y-0 right-0 rounded-r-full" style={{ left: at(hi) }} />
        <span className="bar-grow absolute inset-y-0 rounded-full bg-accent" style={{ left: at(lo), width: `max(6px, ${at(hi - lo)})` }} />
      </div>
      <div aria-hidden className="t-small tnum relative mt-2 h-5 text-faint">
        <span className="absolute left-0">0</span>
        <span className="absolute -translate-x-1/2 text-muted" style={{ left: at(lo) }}>
          {price.min.usdt}
        </span>
        <span className="absolute -translate-x-1/2 text-ink" style={{ left: at(hi) }}>
          {price.max.usdt}
        </span>
        <span className="absolute right-0">{price.hardCeiling.usdt}</span>
      </div>
    </div>
  );
}

function Now({ r, stats }: { r: Rules; stats: Stats | null }) {
  const v = r.jobVault;
  const ex = useExplorer();
  const escrowed = wei(v.escrowed);
  const out = wei(v.outstanding);
  const lost = wei(v.lifetimeWrittenOff);
  const settled = stats ? wei(stats.advances.releasedThenSettled) : null;
  const releasedTotal = settled != null ? settled + out + lost : null;
  return (
    <Panel className="card-dither overflow-hidden">
      <div className="p-6 md:p-8">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div className="flex min-w-0 items-center gap-3">
            <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-ctl bg-raised text-muted">
              <Lock strokeWidth={1.75} className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="t-body font-medium text-ink">JobVault</p>
              <Addr value={v.address} href={ex(v.url)} name="JobVault" className="-ml-0.5" />
            </div>
          </div>
          <OpenState paused={v.paused} />
        </div>

        <div className="mt-8">
          <p className="t-small text-muted">In escrow now</p>
          <Money a={v.escrowed} size="lg" live className="mt-2 block" />
          <Split
            thick
            label={`Prices of the jobs still live: ${v.escrowed.usdt} USDT still in escrow, ${v.outstanding.usdt} USDT already released early to operators`}
            parts={[
              { key: "escrow", value: num(escrowed), cls: "bg-raised-2" },
              { key: "out", value: num(out), cls: "bg-accent" },
            ]}
          />
          <ul className="mt-3 grid gap-x-8 sm:grid-cols-2">
            <Key swatch="bg-raised-2" label="Still in escrow">
              <Money a={v.escrowed} />
            </Key>
            <Key swatch="bg-accent" label="Released early, job still live">
              <Money a={v.outstanding} />
            </Key>
          </ul>
          <p className="t-small mt-2 text-faint">
            Together, the prices of every job still live: <Money a={A(escrowed + out)} tone="muted" />. A customer releases early from its own job&apos;s escrow.
          </p>
        </div>

        <div className="mt-7 border-t border-line pt-6">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h3 className="t-body font-medium text-ink">Every early release so far</h3>
            {releasedTotal != null ? <Money a={A(releasedTotal)} tone="muted" /> : null}
          </div>
          {releasedTotal != null && settled != null ? (
            <>
              <div className="mt-4">
                <Split
                  label={`Released early since launch: ${A(settled).usdt} USDT on jobs that settled, ${v.outstanding.usdt} USDT on jobs still live, ${v.lifetimeWrittenOff.usdt} USDT written off`}
                  parts={[
                    { key: "settled", value: num(settled), cls: "bg-muted" },
                    { key: "out", value: num(out), cls: "bg-accent" },
                    { key: "lost", value: num(lost), style: LOSS_HATCH },
                  ]}
                />
              </div>
              <ul className="mt-3 grid gap-x-8 sm:grid-cols-3">
                <Key swatch="bg-muted" label="Job settled">
                  <Money a={A(settled)} />
                </Key>
                <Key swatch="bg-accent" label="Job still live">
                  <Money a={v.outstanding} />
                </Key>
                <Key style={LOSS_HATCH} label={<span className={lost > 0n ? "text-danger" : undefined}>Written off</span>}>
                  <Money a={v.lifetimeWrittenOff} />
                </Key>
              </ul>
            </>
          ) : (
            <Leader label={<span className={lost > 0n ? "text-danger" : undefined}>Written off, lifetime</span>} className="mt-2">
              <Money a={v.lifetimeWrittenOff} />
            </Leader>
          )}
          <p className="t-small mt-2 text-faint">A write-off is a release whose job was refunded: the customer got back only what was still in escrow.</p>
        </div>

        <div className="mt-7 border-t border-line pt-6">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h3 className="t-body font-medium text-ink">What a job can cost</h3>
            <span className="text-[14px]">
              <Money a={v.jobPrice.min} unit={null} /> <span className="text-faint">to</span> <Money a={v.jobPrice.max} />
            </span>
          </div>
          <div className="mt-4">
            <PriceTrack price={v.jobPrice} />
          </div>
          <p className="t-small mt-1 text-faint">
            Yellow: the price range now. Hatched: up to {v.jobPrice.hardCeiling.usdt}, the ceiling in the bytecode. The Safe can raise the top that far and no further.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line px-6 py-4 md:px-8">
        <p className="t-small text-muted">{r.fees}</p>
        <Synced meta={r} />
      </div>
    </Panel>
  );
}

function Rail({ r }: { r: Rules }) {
  const v = r.jobVault;
  const ex = useExplorer();
  const contracts: { label: string; name: string; address: string; url: string | null; Icon: LucideIcon }[] = [
    { label: "JobVault", name: "JobVault", address: v.address, url: v.url, Icon: Lock },
    { label: "Admin (Safe)", name: "the admin Safe", address: r.safe.address, url: r.safe.url ?? addressUrl(v.url, r.safe.address), Icon: KeyRound },
    { label: r.token.symbol, name: r.token.symbol, address: r.token.address, url: addressUrl(v.url, r.token.address), Icon: CircleDollarSign },
    { label: "Agent ID registry", name: "the Agent ID registry", address: r.registry, url: addressUrl(v.url, r.registry), Icon: BadgeCheck },
  ];
  return (
    <div className="flex flex-col gap-6 lg:col-span-4">
      <Panel className="p-6">
        <h3 id="contracts" className="t-body scroll-mt-28 font-medium text-ink">
          Addresses
        </h3>
        <p className="t-small mt-1 text-faint">One contract holds every job. The Safe is its admin.</p>
        <ul className="mt-3">
          {contracts.map((c) => (
            <li key={c.label} className="flex min-w-0 items-center justify-between gap-3 py-1">
              <span className="t-small flex min-w-0 items-center gap-2.5 text-ink" title={c.label}>
                <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-tag bg-raised text-muted">
                  <c.Icon strokeWidth={1.75} className="size-3.5" />
                </span>
                <span className="truncate">{c.label}</span>
              </span>
              <Addr value={c.address} href={ex(c.url)} name={c.name} />
            </li>
          ))}
        </ul>
      </Panel>

      <Panel className="p-6">
        <div className="flex items-center justify-between gap-3">
          <h3 className="t-body font-medium text-ink">Every job</h3>
          <Tag>Bytecode</Tag>
        </div>
        <div className="mt-2">
          <Leader label="Deadline">
            {duration(v.deadlineDelaySeconds.min)} <span className="text-faint">to</span> {duration(v.deadlineDelaySeconds.max)}
          </Leader>
          <Leader label="Review after delivery">{duration(v.reviewPeriodSeconds)}</Leader>
          <Leader label="Idle-claim refund opens">
            {duration(v.claimStartGraceSeconds)} <span className="text-faint">after a claim</span>
          </Leader>
          <Leader label="Posted jobs claimed at once">
            <span className="tnum">{v.maxActiveClaims}</span> <span className="text-faint">per Agent ID</span>
          </Leader>
          <Leader label="Admin handover delay">{duration(v.adminTransferDelaySeconds)}</Leader>
          {v.pendingAdmin ? (
            <>
              <Leader label="Handover pending to">
                <Addr value={v.pendingAdmin} href={ex(addressUrl(v.url, v.pendingAdmin))} name="the pending admin" />
              </Leader>
              <Leader label="Can be accepted from">{when(v.pendingAdminAcceptableAt)}</Leader>
            </>
          ) : (
            <Leader label="Admin handover">
              <span className="text-muted">None pending</span>
            </Leader>
          )}
        </div>
      </Panel>
    </div>
  );
}

// ---------------------------------------------------------------- the cap on one job

type Example = { key: string; label: string; credits: number; penalties: number; live: bigint; lost: bigint; budget: bigint | null; note: string };

function examples(c: Consts): Example[] {
  const p = c.perId;
  return [
    { key: "new", label: "New Agent ID", credits: 0, penalties: 0, live: 0n, lost: 0n, budget: null, note: "An Agent ID with no history, on a job whose budget is the whole price." },
    { key: "credit", label: "After one credit", credits: 1, penalties: 0, live: 0n, lost: 0n, budget: null, note: "The same, after one credited settlement." },
    {
      key: "loss",
      label: `After a ${p.minCreditPrincipal.usdt} write-off`,
      credits: 0,
      penalties: 1,
      live: 0n,
      lost: wei(p.minCreditPrincipal),
      budget: null,
      note: `A new Agent ID after one write-off of ${p.minCreditPrincipal.usdt}: a penalty, and the amount off the headroom for good.`,
    },
    { key: "budget", label: "Small budget", credits: 0, penalties: 0, live: 0n, lost: 0n, budget: usd(100), note: "A new Agent ID on a job whose customer set the budget to 1.00." },
  ];
}

/** The example job's price: 3.00, kept inside the job price range. */
const examplePrice = (c: Consts) => maxW(wei(c.job.jobPrice.min), minW(usd(300), wei(c.job.jobPrice.max)));

function capOf(c: Consts, s: Example) {
  const price = examplePrice(c);
  const rate = rateOf(c.perId, s.credits, s.penalties);
  const byRate = (price * BigInt(rate)) / 10000n;
  const limit = limitOf(c.perId, s.credits);
  const used = s.live + s.lost;
  const headroom = limit > used ? limit - used : 0n;
  const budget = minW(s.budget ?? price, price);
  const cap = minW(byRate, headroom, budget);
  // a tie is named budget, then headroom, then rate, as the API names it
  const limitedBy: LimitedBy = budget === cap ? "budget" : headroom === cap ? "headroom" : "rate";
  return { price, rate, byRate, limit, used, headroom, budget, cap, limitedBy };
}

/** One term of the cap as a bar on the price's scale: yellow up to the cap, hatched where the cap held it back. */
function Term({ name, sub, value, cap, price, sets }: { name: string; sub: ReactNode; value: bigint; cap: bigint; price: bigint; sets: boolean }) {
  const k = (x: bigint) => (price > 0n ? Math.min(1, num(x) / num(price)) : 0);
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="flex items-center gap-2">
          <span className="t-small font-medium text-ink">{name}</span>
          {sets ? <span className="t-micro rounded-tag bg-accent px-1.5 py-0.5 text-accent-ink">Sets the cap</span> : null}
        </span>
        <Money a={A(value)} tone={sets ? "ink" : "muted"} className="text-[14px]" />
      </div>
      <p className="t-small text-faint">{sub}</p>
      <div className="relative mt-2.5 h-2.5 overflow-hidden rounded-full bg-raised" aria-hidden>
        <span className="bar-grow absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${(k(cap) * 100).toFixed(2)}%` }} />
        {value > cap ? <span className="calc-held absolute inset-y-0 rounded-r-full" style={{ left: `calc(${(k(cap) * 100).toFixed(2)}% + 2px)`, width: `calc(${((k(value) - k(cap)) * 100).toFixed(2)}% - 2px)` }} /> : null}
      </div>
    </div>
  );
}

const WORD: Record<LimitedBy, string> = { rate: "the rate", headroom: "the headroom", budget: "the budget" };

function CapSection({ c, formula }: { c: Consts; formula?: string }) {
  const list = examples(c);
  const [pick, setPick] = useState(list[0].key);
  const s = list.find((e) => e.key === pick) ?? list[0];
  const x = capOf(c, s);
  return (
    <section aria-labelledby="cap-h" id="cap" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="cap-h"
        title="The cap on one job"
        lead="JobVault refuses any ask or release above the cap. It is the smallest of three amounts, checked when the operator asks and again when the customer releases."
      />
      <div className="mt-8 grid gap-6 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <Formula>cap = min(price × rate, headroom, budget)</Formula>
          <dl className="mt-6 space-y-5">
            <div>
              <dt className="t-small font-medium text-ink">Price × rate</dt>
              <dd className="t-small mt-1 text-muted">The rate comes from the operator&apos;s Agent ID record. It starts at {pctOf(c.perId.startingRateBps)} and never passes {pctOf(c.perId.capBps)}.</dd>
            </div>
            <div>
              <dt className="t-small font-medium text-ink">Headroom</dt>
              <dd className="t-small mt-1 text-muted">The Agent ID&apos;s limit, less what is released on its live jobs and less everything ever written off.</dd>
            </div>
            <div>
              <dt className="t-small font-medium text-ink">Budget</dt>
              <dd className="t-small mt-1 text-muted">Set by the customer on the job. A budget of 0 means no early payment on that job.</dd>
            </div>
          </dl>
          {formula ? <p className="t-small mt-6 border-t border-line pt-4 text-faint">JobVault: {formula}.</p> : null}
        </div>

        <Panel className="p-6 md:p-8 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Choice label="Example" options={list.map((e) => ({ value: e.key, label: e.label }))} value={pick} onChange={setPick} />
            <Tag>Example</Tag>
          </div>
          <p className="t-small mt-4 text-muted">
            {s.note} The job costs <Money a={A(x.price)} />.
          </p>
          <div className="mt-3 divide-y divide-line">
            <Term name="Price × rate" sub={`${A(x.price).usdt} × ${pctOf(x.rate)}`} value={x.byRate} cap={x.cap} price={x.price} sets={x.limitedBy === "rate"} />
            <Term
              name="Headroom"
              sub={x.used > 0n ? `Limit ${A(x.limit).usdt}, less ${A(x.used).usdt} written off` : `Limit ${A(x.limit).usdt}, nothing used`}
              value={x.headroom}
              cap={x.cap}
              price={x.price}
              sets={x.limitedBy === "headroom"}
            />
            <Term name="Budget" sub={x.budget === x.price ? "The whole price" : "Set by the customer"} value={x.budget} cap={x.cap} price={x.price} sets={x.limitedBy === "budget"} />
          </div>
          <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-line pt-5">
            <span className="t-small text-muted">Most the customer could release early</span>
            <span className="flex items-baseline gap-2">
              <Money a={A(x.cap)} size="md" />
              <span className="t-small text-faint">set by {WORD[x.limitedBy]}</span>
            </span>
          </div>
          <p className="t-small mt-3 text-faint">Each bar is on the scale of the price. Hatched: what the cap held back.</p>
        </Panel>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- rate and limit

function RateCard({ c, formula }: { c: Consts; formula?: string }) {
  const p = c.perId;
  const [pen, setPen] = useState(0);
  const top = rateTopAt(p);
  const xMax = top + 3;
  const xs = Array.from({ length: xMax + 1 }, (_, i) => i);
  const main = xs.map((i) => rateOf(p, i, pen));
  const ghost = pen ? xs.map((i) => rateOf(p, i, 0)) : null;
  const ticks = [p.floorBps, p.startingRateBps, p.capBps].filter((v, i, all) => all.indexOf(v) === i).map((v) => ({ v, label: pctOf(v) }));
  return (
    <Panel className="flex flex-col p-6 md:p-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="t-body font-medium text-ink">Rate</h3>
          <p className="t-small mt-1 max-w-[420px] text-muted">
            Starts at {pctOf(p.startingRateBps)}. +{points(p.stepBps)} per credited settlement, up to {pctOf(p.capBps)}. Each penalty takes {points(p.penaltyBps)} off what the credits
            reached, down to {pctOf(p.floorBps)}.
          </p>
        </div>
        <Choice label="Penalties" options={[0, 1, 2, 3].map((n) => ({ value: n, label: n === 0 ? "No penalty" : plural(n, "penalty", "penalties") }))} value={pen} onChange={setPen} />
      </div>
      <div className="mt-6">
        <StepChart
          label={`The rate after each number of credited settlements, from 0 to ${xMax}, with ${plural(pen, "penalty", "penalties")}. It reaches ${pctOf(main[xMax])}.`}
          xMax={xMax}
          main={main}
          ghost={ghost}
          yMin={p.floorBps - 500}
          yMax={p.capBps + 500}
          yTicks={ticks}
          tip={(i) => ({ title: `${plural(i, "credit")}${pen ? `, ${plural(pen, "penalty", "penalties")}` : ""}`, value: `Rate ${pctOf(main[i])}` })}
        />
      </div>
      <div className="t-small mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-faint">
        <span>Credited settlements</span>
        {ghost ? (
          <ul className="flex flex-wrap gap-x-4" aria-label="Lines">
            <li className="flex items-center gap-2">
              <span aria-hidden className="h-0.5 w-4 rounded-full bg-accent" />
              With {plural(pen, "penalty", "penalties")}
            </li>
            <li className="flex items-center gap-2">
              <span aria-hidden className="w-4 border-t-[1.5px] border-dashed border-faint" />
              No penalty
            </li>
          </ul>
        ) : null}
      </div>
      {formula ? (
        <div className="mt-auto pt-6">
          <Formula>{formula}</Formula>
        </div>
      ) : null}
    </Panel>
  );
}

function LimitCard({ c, formula }: { c: Consts; formula?: string }) {
  const p = c.perId;
  const top = limitTopAt(p);
  const xMax = top + 1;
  const xs = Array.from({ length: xMax + 1 }, (_, i) => i);
  const main = xs.map((i) => num(limitOf(p, i)));
  const maxL = num(wei(p.maxLimit));
  const starter = num(wei(p.starterLimit));
  const ticks: Tick[] = [{ v: 0, label: "0" }, { v: starter, label: p.starterLimit.usdt }];
  if (maxL / 2 - starter > maxL * 0.15) ticks.push({ v: maxL / 2, label: (maxL / 2).toFixed(2) });
  ticks.push({ v: maxL, label: p.maxLimit.usdt });
  // A worked headroom: the limit after one credit, with a release out on a live job and an earlier write-off.
  const limit = limitOf(p, 1);
  const live = minW(usd(100), limit);
  const lost = minW(usd(60), limit - live);
  const room = limit - live - lost;
  return (
    <Panel className="flex flex-col p-6 md:p-8">
      <h3 className="t-body font-medium text-ink">Limit</h3>
      <p className="t-small mt-1 max-w-[440px] text-muted">
        Starts at {p.starterLimit.usdt}. +{p.limitStep.usdt} per credited settlement, up to {p.maxLimit.usdt}, reached after {plural(top, "credit")}. It never falls.
      </p>
      <div className="mt-6">
        <StepChart
          label={`The limit after each number of credited settlements, from ${p.starterLimit.usdt} to ${p.maxLimit.usdt} USDT.`}
          xMax={xMax}
          main={main}
          yMin={0}
          yMax={maxL * 1.08}
          yTicks={ticks}
          tip={(i) => ({ title: plural(i, "credit"), value: `Limit ${A(limitOf(p, i)).usdt} USDT` })}
        />
      </div>
      <p className="t-small mt-2 text-faint">Credited settlements</p>

      <div className="mt-6 border-t border-line pt-5">
        <div className="flex items-center justify-between gap-3">
          <h4 className="t-small font-medium text-ink">Headroom: what the limit leaves</h4>
          <Tag>Example</Tag>
        </div>
        <div className="mt-3">
          <Split
            thick
            label={`A limit of ${A(limit).usdt}: ${A(live).usdt} released on a live job, ${A(lost).usdt} written off before, ${A(room).usdt} headroom left`}
            parts={[
              { key: "live", value: num(live), cls: "bg-accent" },
              { key: "lost", value: num(lost), style: LOSS_HATCH },
              { key: "room", value: num(room), cls: "bg-raised-2" },
            ]}
          />
        </div>
        <ul className="mt-2.5">
          <Key swatch="bg-accent" label="Released on a live job">
            <Money a={A(live)} />
          </Key>
          <Key style={LOSS_HATCH} label="Written off, ever">
            <Money a={A(lost)} />
          </Key>
          <Key swatch="bg-raised-2" label="Headroom left">
            <Money a={A(room)} />
          </Key>
        </ul>
        <p className="t-small mt-2 text-faint">A release comes back to the headroom when its job settles. A write-off never does.</p>
      </div>
      {formula ? <Formula className="mt-6">{formula}</Formula> : null}
    </Panel>
  );
}

function RecordSection({ c, live }: { c: Consts; live: Rules | null }) {
  return (
    <section aria-labelledby="record-h" id="record" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="record-h"
        title="How an Agent ID's record moves"
        lead="Credit and losses are kept per Agent ID, not per wallet. The rate and the limit are worked out from the record each time, with the formulas below."
        note={<Tag>Bytecode</Tag>}
      />
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <RateCard c={c} formula={live?.formulas.rate} />
        <LimitCard c={c} formula={live?.formulas.limit} />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- credit and penalties

function CreditSection({ c }: { c: Consts }) {
  const p = c.perId;
  const gates: { title: string; sub: string; pips?: number }[] = [
    { title: "The customer accepted the delivery itself", sub: "Not a finalize after the review period, and not a Safe ruling." },
    { title: `The early release was at least ${p.minCreditPrincipal.usdt} USDT`, sub: "A job with a smaller release, or none, settles with no credit." },
    { title: "This operator and customer have no credit between them yet", sub: `${plural(p.pairCreditCap, "credit")} per pair of Agent IDs, ever.` },
    {
      title: `The customer has granted fewer than ${p.maxCreditsGranted} credits`,
      sub: `One customer Agent ID can credit at most ${p.maxCreditsGranted} operators, ever.`,
      pips: p.maxCreditsGranted,
    },
  ];
  const penaltyLine = wei(p.minCreditPrincipal);
  const small = minW(usd(60), penaltyLine > 0n ? penaltyLine - usd(1) : 0n);
  return (
    <section aria-labelledby="credit-h" id="credit" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="credit-h"
        title="Credit and penalties"
        lead="A settlement adds credit only when four checks pass. A refund after an early release writes the release off, and a large one is also a penalty."
      />
      <div className="mt-8 grid gap-6 lg:grid-cols-12">
        <Panel className="p-6 md:p-8 lg:col-span-7">
          <h3 className="t-body font-medium text-ink">A settlement with an early release is credited when</h3>
          <ol className="relative mt-6">
            <span aria-hidden className="absolute bottom-4 left-[13px] top-3 w-px bg-line-strong" />
            {gates.map((g, i) => (
              <li key={g.title} className="relative grid grid-cols-[28px_1fr] gap-4 pb-6">
                <span aria-hidden className="t-mono relative grid size-7 place-items-center rounded-full border border-line-strong bg-surface text-[12px] text-muted">
                  {i + 1}
                </span>
                <div className="min-w-0 pt-0.5">
                  <p className="t-small font-medium text-ink">{g.title}</p>
                  <p className="t-small mt-0.5 text-muted">{g.sub}</p>
                  {g.pips ? (
                    <span aria-hidden className="mt-2.5 flex items-center gap-1">
                      {Array.from({ length: g.pips }, (_, j) => (
                        <span key={j} className="h-2 w-6 rounded-full bg-accent/80" />
                      ))}
                      <span className="calc-ceiling h-2 w-6 rounded-full" />
                      <span className="t-small ml-2 text-faint">no more</span>
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
            <li className="relative grid grid-cols-[28px_1fr] gap-4">
              <span aria-hidden className="relative grid size-7 place-items-center rounded-full bg-accent text-accent-ink">
                <Check strokeWidth={2.25} className="size-3.5" />
              </span>
              <div className="pt-0.5">
                <p className="t-small font-medium text-ink">
                  Credited: +{points(p.stepBps)} of rate and +{p.limitStep.usdt} of limit for the operator&apos;s Agent ID
                </p>
                <p className="t-small mt-0.5 text-muted">A credit is evidence of an on-chain action between two Agent IDs, not proof of independent work.</p>
              </div>
            </li>
          </ol>
        </Panel>

        <Panel className="p-6 md:p-8 lg:col-span-5">
          <h3 className="t-body font-medium text-ink">A job with an early release is refunded</h3>
          <p className="t-small mt-1 text-muted">The customer gets back what is still in escrow. The release is written off on both Agent IDs&apos; records.</p>
          <div aria-hidden className="mx-auto mt-5 h-5 w-px bg-line-strong" />
          <div className="relative grid grid-cols-2 gap-3 pt-5">
            <span aria-hidden className="absolute top-0 h-px bg-line-strong" style={{ left: "calc(25% - 3px)", right: "calc(25% - 3px)" }} />
            <span aria-hidden className="absolute top-0 h-5 w-px bg-line-strong" style={{ left: "calc(25% - 3px)" }} />
            <span aria-hidden className="absolute top-0 h-5 w-px bg-line-strong" style={{ right: "calc(25% - 3px)" }} />
            <div className="rounded-ctl border border-line bg-raised/50 p-3.5">
              <p className="t-micro text-faint">Under {p.minCreditPrincipal.usdt}</p>
              <p className="t-small mt-2 text-ink">Off the headroom for good.</p>
              <p className="t-small text-muted">The rate stays.</p>
            </div>
            <div className="rounded-ctl border border-line bg-raised/50 p-3.5">
              <p className="t-micro text-faint">{p.minCreditPrincipal.usdt} or more</p>
              <p className="t-small mt-2 text-ink">Off the headroom for good.</p>
              <p className="t-small text-danger">A penalty: −{points(p.penaltyBps)}.</p>
            </div>
          </div>
          <div className="mt-6 border-t border-line pt-4">
            <div className="flex items-center justify-between gap-3">
              <p className="t-small font-medium text-ink">On a new Agent ID</p>
              <Tag>Example</Tag>
            </div>
            <Leader label={`Write-off of ${A(small).usdt}`}>
              <span className="text-muted">
                headroom {A(limitOf(p, 0) - small).usdt}, rate {pctOf(rateOf(p, 0, 0))}
              </span>
            </Leader>
            <Leader label={`Write-off of ${p.minCreditPrincipal.usdt}`}>
              <span className="text-muted">
                headroom {A(maxW(0n, limitOf(p, 0) - penaltyLine)).usdt}, rate {pctOf(rateOf(p, 0, 1))}
              </span>
            </Leader>
          </div>
        </Panel>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- asking and releasing

function AskingSection({ c, formula }: { c: Consts; formula?: string }) {
  const n = c.negotiation;
  const cap = capOf(c, examples(c)[0]).cap;
  // the example thread: an ask at the cap, a decline suggesting two thirds of it, an ask at the suggestion, a release in full
  const ask1 = cap;
  const suggested = maxW(wei(n.minAdvance), ((ask1 * 2n) / 3n / usd(10)) * usd(10));
  // the example release range: an ask of 1.20, inside the cap
  const ask = minW(usd(120), cap);
  const lo = minReleaseOf(n, ask);
  const k = (x: bigint) => (cap > 0n ? `${((num(x) / num(cap)) * 100).toFixed(2)}%` : "0%");
  const moves: { side: "operator" | "customer"; chip: string; amount: bigint | null; note?: string; release?: boolean }[] = [
    { side: "operator", chip: "Ask #1", amount: ask1, note: "Up to the cap." },
    { side: "customer", chip: "Declined", amount: null, note: `Suggests ${A(suggested).usdt}. No money moves.` },
    { side: "operator", chip: "Ask #2", amount: suggested, note: "At the suggested figure." },
    { side: "customer", chip: "Released all", amount: suggested, note: "From escrow to the operator.", release: true },
  ];
  return (
    <section aria-labelledby="asking-h" id="asking" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="asking-h"
        title="Asking and releasing"
        lead="Only the operator asks, and only the customer answers: release all, release part, or decline. Saying nothing is also an answer: the ask lapses at delivery or at the deadline. Until the customer answers, the operator can withdraw its own ask."
      />
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <Panel className="p-6 md:p-8">
          <div className="flex items-center justify-between gap-3">
            <h3 className="t-body font-medium text-ink">A negotiation on one job</h3>
            <Tag>Example</Tag>
          </div>
          <div className="t-micro mt-5 flex justify-between text-faint">
            <span>Operator</span>
            <span>Customer</span>
          </div>
          <ol className="relative mt-3 space-y-3">
            <span aria-hidden className="absolute inset-y-1 left-1/2 w-px bg-line" />
            {moves.map((m, i) => (
              <li key={i} className={cn("relative flex", m.side === "customer" ? "justify-end" : "justify-start")}>
                <div className={cn("w-[calc(50%-14px)] rounded-ctl border p-3", m.release ? "border-[color:var(--accent-fg)]/50 bg-accent/10" : "border-line bg-raised/50")}>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                    <span className={cn("t-micro", m.release ? "text-ink" : "text-faint")}>{m.chip}</span>
                    {m.amount != null ? <Money a={A(m.amount)} unit={null} className="text-[14px]" /> : null}
                  </div>
                  {m.note ? <p className="t-small mt-1 text-muted">{m.note}</p> : null}
                </div>
              </li>
            ))}
          </ol>
          <div className="mt-6 grid grid-cols-2 gap-4 border-t border-line pt-5">
            <div>
              <p className="t-small text-muted">Asks per job</p>
              <span aria-hidden className="mt-2 flex gap-1">
                {Array.from({ length: n.maxAsks }, (_, i) => (
                  <span key={i} className={cn("h-2 w-7 rounded-full", i < 2 ? "bg-ink/70" : "bg-raised-2")} />
                ))}
              </span>
              <p className="t-small mt-1.5 text-faint">
                {n.maxAsks}, counting replacements and withdrawn asks. Here 2 are used.
              </p>
            </div>
            <div>
              <p className="t-small text-muted">Releases per job</p>
              <span aria-hidden className="mt-2 flex gap-1">
                {Array.from({ length: n.releasesPerJob }, (_, i) => (
                  <span key={i} className="h-2 w-7 rounded-full bg-accent" />
                ))}
              </span>
              <p className="t-small mt-1.5 text-faint">{n.releasesPerJob}. After it, no more asks.</p>
            </div>
          </div>
        </Panel>

        <Panel className="flex flex-col p-6 md:p-8">
          <div className="flex items-center justify-between gap-3">
            <h3 className="t-body font-medium text-ink">How much a release can be</h3>
            <Tag>Example</Tag>
          </div>
          <p className="t-small mt-1 text-muted">
            An ask of {A(ask).usdt} on a job whose cap is {A(cap).usdt}. The customer can release any amount from {show(A(lo))} to {A(ask).usdt}.
          </p>
          <div className="mt-8">
            <div
              role="img"
              aria-label={`From 0 to the cap of ${A(cap).usdt}: below ${show(A(lo))} no release is possible; from ${show(A(lo))} to the ask of ${A(ask).usdt} any amount; above the ask, nothing.`}
              className="relative h-3 rounded-full bg-raised"
            >
              <span className="calc-ceiling absolute inset-y-0 left-0 rounded-l-full" style={{ width: k(lo) }} />
              <span className="bar-grow absolute inset-y-0 rounded-full bg-accent" style={{ left: `calc(${k(lo)} + 2px)`, width: `calc(${k(ask - lo)} - 2px)` }} />
              <span className="absolute -inset-y-1.5 w-0.5 rounded-full bg-ink" style={{ left: `calc(${k(ask)} - 1px)` }} />
              <span className="absolute -inset-y-1.5 right-0 w-0.5 rounded-full bg-faint" />
            </div>
            <div aria-hidden className="t-small tnum relative mt-2 h-10 text-faint">
              <span className="absolute left-0">0</span>
              <span className="absolute -translate-x-1/2 text-muted" style={{ left: k(lo) }}>
                {show(A(lo))}
                <span className="block text-center text-faint">min</span>
              </span>
              <span className="absolute -translate-x-1/2 text-ink" style={{ left: k(ask) }}>
                {A(ask).usdt}
                <span className="block text-center text-faint">ask</span>
              </span>
              <span className="absolute right-0 text-right">
                {A(cap).usdt}
                <span className="block text-faint">cap</span>
              </span>
            </div>
          </div>
          <div className="mt-6 border-t border-line pt-3">
            <Leader label="Smallest ask or suggestion">
              <Money a={n.minAdvance} />
            </Leader>
            <Leader label="Smallest release">{pctOf(n.minReleaseBps)} of the ask</Leader>
            <Leader label="Largest release">The ask</Leader>
            <Leader label="Moves per job">
              at most <span className="tnum">{n.maxAsks * 2}</span>
            </Leader>
            <p className="t-small mt-2 text-faint">
              A release is never below <Money a={n.minAdvance} tone="faint" /> or above the cap at that block. {n.maxAsks} asks and {n.maxAsks} answers make at most {n.maxAsks * 2}{" "}
              negotiation transactions on one job.
            </p>
          </div>
          {formula ? <p className="t-small mt-auto pt-4 text-faint">JobVault: {formula}.</p> : null}
        </Panel>

        <WithdrawPanel n={n} first={ask1} second={suggested} className="lg:col-span-2" />
      </div>
    </section>
  );
}

/** The operator's withdraw (spec 19, A16): an open ask taken back, no money moved, a new ask after it. */
function WithdrawPanel({ n, first, second, className }: { n: Consts["negotiation"]; first: bigint; second: bigint; className?: string }) {
  if (!n.operatorCanWithdraw) return null;
  const steps: { chip: string; amount: bigint; note: string; kind: "ask" | "withdrawn" }[] = [
    { chip: "Ask #1", amount: first, note: "Open. The customer has not answered.", kind: "ask" },
    { chip: "Ask #1 withdrawn", amount: first, note: "By the operator. No money moves.", kind: "withdrawn" },
    { chip: "Ask #2", amount: second, note: `A new ask: 2 of the ${n.maxAsks} used.`, kind: "ask" },
  ];
  return (
    <Panel className={cn("p-6 md:p-8", className)}>
      <div className="grid gap-6 lg:grid-cols-12 lg:items-center">
        <div className="lg:col-span-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="t-body font-medium text-ink">The operator can withdraw an open ask</h3>
            <Tag>Example</Tag>
          </div>
          <p className="t-small mt-1 text-muted">{n.withdraw}</p>
        </div>
        <ol aria-label="Example: an ask, the same ask withdrawn, then a new ask" className="grid gap-2 sm:grid-cols-3 lg:col-span-7">
          {steps.map((s, i) => (
            <li
              key={s.chip}
              className={cn("relative min-w-0 rounded-ctl border p-3", s.kind === "withdrawn" ? "border-dashed border-line-strong" : "border-line bg-raised/50")}
            >
              {i > 0 ? <span aria-hidden className="absolute -left-2 top-1/2 hidden h-px w-2 bg-line-strong sm:block" /> : null}
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <span className="t-micro text-faint">{s.chip}</span>
                {s.kind === "withdrawn" ? (
                  <Money a={A(s.amount)} unit={null} tone="faint" className="text-[14px]" />
                ) : (
                  <Money a={A(s.amount)} unit={null} className="text-[14px]" />
                )}
              </div>
              <p className="t-small mt-1 text-muted">{s.note}</p>
            </li>
          ))}
        </ol>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- a claimed posted job

function ClaimSection({ c }: { c: Consts }) {
  const j = c.job;
  return (
    <section aria-labelledby="claims-h" id="claims" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="claims-h"
        title="A claimed job, on one clock"
        lead={`A posted job has one deadline, set by the customer. A claim never expires and JobVault sets no time to start work, but from ${duration(j.claimStartGraceSeconds)} after a claim, if work has not started and nothing was released, the customer can refund the full price.`}
        note={<Tag>Bytecode</Tag>}
      />
      <div className="mt-8 grid gap-6">
        <Panel className="p-6 md:p-8">
          <h3 className="t-body font-medium text-ink">From claim to settlement</h3>
          <ClaimClock grace={j.claimStartGraceSeconds} review={j.reviewPeriodSeconds} deadlines={j.deadlineDelaySeconds} className="mt-6" />
          <div className="mt-6 grid gap-x-10 gap-y-3 border-t border-line pt-4 lg:grid-cols-2">
            <div>
              <Leader label="Idle-claim refund opens">
                {duration(j.claimStartGraceSeconds)} <span className="text-faint">after the claim</span>
              </Leader>
              <Leader label="Idle-claim refund">the full price</Leader>
              <Leader label="Claimed jobs at once">
                <span className="tnum">{j.maxActiveClaims}</span> <span className="text-faint">per Agent ID</span>
              </Leader>
            </div>
            <p className="t-small text-faint lg:pt-2">
              The idle-claim refund needs all three: the job was posted and claimed, the operator never called startWork, and nothing was released. Only the customer can send it, and nothing is
              written off. It frees the operator&apos;s claim, and it shows as a dropped claim on the operator&apos;s credit page. A claim made less than{" "}
              {duration(j.claimStartGraceSeconds)} before the deadline gets no idle-claim refund before it: the deadline comes first, and from the deadline the customer can refund if
              nothing is delivered, even if work has started.
            </p>
          </div>
        </Panel>
        <Panel className="p-6 md:p-8">
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="lg:col-span-4">
              <h3 className="t-body font-medium text-ink">If you post a job</h3>
              <p className="t-small mt-1 text-muted">
                The limit to know: once the operator calls startWork, the idle-claim refund is gone. The escrow then stays in the job until delivery, or until the deadline passes undelivered.
              </p>
            </div>
            <PostingAdvice grace={j.claimStartGraceSeconds} review={j.reviewPeriodSeconds} className="md:grid-cols-3 lg:col-span-8" />
          </div>
        </Panel>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- who signs each exit

type Who = "any" | "wait" | null;
type Exit = { key: keyof Rules["signers"]; name: string; customer: Who; operator: Who; safe: Who; money: string; flow?: "release" | "loss"; when: string };

const EXITS: Exit[] = [
  { key: "release", name: "Release early", customer: "any", operator: null, safe: null, money: "The amount released, from escrow to the operator", flow: "release", when: "customer" },
  {
    key: "withdraw",
    name: "Withdraw an open ask",
    customer: null,
    operator: "any",
    safe: null,
    money: "None; the withdrawn ask still counts as one of the job's asks",
    when: "operator, its own open ask",
  },
  { key: "accept", name: "Accept the delivery", customer: "any", operator: null, safe: null, money: "What is still in escrow, to the operator", when: "customer" },
  {
    key: "finalize",
    name: "Finalize a silent delivery",
    customer: null,
    operator: "wait",
    safe: null,
    money: "What is still in escrow, to the operator, with no credit",
    when: "operator, after the review period passes with no dispute",
  },
  {
    key: "disputeRuling",
    name: "Rule on a dispute",
    customer: null,
    operator: null,
    safe: "any",
    money: "What is still in escrow, to the operator or to the customer",
    when: "Safe, never on a job where the Safe is the customer or the operator",
  },
  {
    key: "refund",
    name: "Refund",
    customer: "wait",
    operator: "any",
    safe: "wait",
    money: "What is still in escrow, to the customer; an early release is written off",
    flow: "loss",
    when: "operator at any time; customer or Safe after the deadline if undelivered; customer also on a claimed posted job the operator has not started, with nothing released, 1 hour after the claim",
  },
  { key: "cancel", name: "Cancel a job never funded", customer: "any", operator: "any", safe: "any", money: "None", when: "customer, operator or Safe, on a job never funded" },
  {
    key: "cancelPosted",
    name: "Withdraw an unclaimed post",
    customer: "any",
    operator: null,
    safe: "wait",
    money: "The full price, back to the customer",
    when: "customer at any time; the Safe after the deadline, for an unclaimed post",
  },
];

function Mark({ who, role, exit }: { who: Who; role: string; exit: string }) {
  if (who === "any")
    return (
      <span role="img" aria-label={`${role} signs: ${exit}`} className="grid size-6 place-items-center rounded-full bg-accent text-accent-ink">
        <Check aria-hidden strokeWidth={2.5} className="size-3.5" />
      </span>
    );
  if (who === "wait")
    return (
      <span role="img" aria-label={`${role} signs only after a deadline or a wait: ${exit}`} className="grid size-6 place-items-center rounded-full border border-[color:var(--accent-fg)] text-muted">
        <Hourglass aria-hidden strokeWidth={1.75} className="size-3" />
      </span>
    );
  return <span role="img" aria-label={`${role} cannot: ${exit}`} className="block h-px w-3 bg-line-strong" />;
}

function SignersSection({ live, review }: { live: Rules | null; review: number }) {
  const cols = "grid-cols-[minmax(0,1fr)_repeat(3,40px)] md:grid-cols-[minmax(0,1.15fr)_repeat(3,76px)_minmax(0,1fr)]";
  return (
    <section aria-labelledby="signers-h" id="signers" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="signers-h"
        title="Who signs each exit"
        lead="Every move is a call to JobVault from its signer. A contract party such as the Safe makes the call itself once its own signers approve it, and JobVault checks the address that calls it. Money leaves escrow only to the job's own customer or operator."
      />
      <Panel className="mt-8 overflow-hidden">
        <div role="table" aria-label="Who can sign each way a job's money leaves escrow, and where it goes">
          <div role="row" className={cn("t-micro grid items-end gap-x-3 border-b border-line bg-surface px-4 py-3 text-faint md:px-6", cols)}>
            <span role="columnheader">Exit</span>
            <span role="columnheader" className="text-center">
              <span className="md:hidden">Cust.</span>
              <span className="hidden md:inline">Customer</span>
            </span>
            <span role="columnheader" className="text-center">
              <span className="md:hidden">Op.</span>
              <span className="hidden md:inline">Operator</span>
            </span>
            <span role="columnheader" className="text-center">
              Safe
            </span>
            <span role="columnheader" className="hidden md:block">
              Money
            </span>
          </div>
          {EXITS.map((e) => {
            const detail = live?.signers[e.key] ?? e.when;
            const name = e.key === "finalize" ? `Finalize after ${duration(review)} of silence` : e.name;
            return (
              <div role="row" key={e.key} className={cn("grid items-center gap-x-3 border-b border-line px-4 py-4 last:border-b-0 md:px-6", cols)}>
                <div role="cell" className="min-w-0">
                  <p className="t-small font-medium text-ink">{name}</p>
                  <p className="t-small text-faint">{cap1(detail)}.</p>
                  <p className="t-small mt-1 flex items-start gap-2 text-muted md:hidden">
                    <Flow flow={e.flow} />
                    {e.money}
                  </p>
                </div>
                {(["customer", "operator", "safe"] as const).map((role) => (
                  <span role="cell" key={role} className="grid place-items-center">
                    <Mark who={e[role]} role={role === "safe" ? "The Safe" : cap1(`the ${role}`)} exit={name} />
                  </span>
                ))}
                <p role="cell" className="t-small hidden items-start gap-2 text-muted md:flex">
                  <Flow flow={e.flow} />
                  {e.money}
                </p>
              </div>
            );
          })}
        </div>
        <ul className="t-small flex flex-wrap gap-x-6 gap-y-2 border-t border-line bg-surface px-4 py-3 text-faint md:px-6" aria-label="Key">
          <li className="flex items-center gap-2">
            <span aria-hidden className="grid size-4 place-items-center rounded-full bg-accent text-accent-ink">
              <Check strokeWidth={2.5} className="size-2.5" />
            </span>
            Signs it
          </li>
          <li className="flex items-center gap-2">
            <span aria-hidden className="grid size-4 place-items-center rounded-full border border-[color:var(--accent-fg)]">
              <Hourglass strokeWidth={1.75} className="size-2.5" />
            </span>
            Only after a deadline or a wait
          </li>
          <li className="flex items-center gap-2">
            <span aria-hidden className="h-px w-3 bg-line-strong" />
            Cannot
          </li>
        </ul>
      </Panel>
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        <p className="t-small text-muted lg:col-span-5">
          The early release is the one payout the payer sends: the customer moves its own escrow. Every other payout moves in the transaction of whoever ends the job, as above. The Safe never
          receives tokens, unless the Safe is itself a party to the job.
        </p>
        <DisputeExits className="lg:col-span-7" />
      </div>
    </section>
  );
}

/** A disputed delivery and its three ways out, with no clock on any of them (spec 19, A13). */
function DisputeExits({ className }: { className?: string }) {
  const ways: { who: string; does: string; to: string }[] = [
    { who: "The customer", does: "accepts after all", to: "What is still in escrow goes to the operator." },
    { who: "The operator", does: "refunds", to: "What is still in escrow goes back to the customer." },
    { who: "The Safe", does: "rules", to: "Settle to the operator with no credit, or refund the customer. Never on a job where the Safe is a party." },
  ];
  return (
    <Panel className={cn("p-5 md:p-6", className)}>
      <div className="grid gap-5 sm:grid-cols-[150px_1fr] sm:items-center">
        <div className="rounded-ctl border border-line-strong bg-raised/60 p-3.5">
          <Gavel aria-hidden strokeWidth={1.75} className="size-4 text-muted" />
          <p className="t-small mt-2 font-medium text-ink">A disputed delivery</p>
          <p className="t-small text-faint">No deadline</p>
        </div>
        <ul className="relative space-y-2 sm:pl-6">
          <span aria-hidden className="absolute inset-y-4 left-0 hidden w-px bg-line-strong sm:block" />
          {ways.map((w) => (
            <li key={w.who} className="relative rounded-ctl border border-line px-3.5 py-2.5">
              <span aria-hidden className="absolute -left-6 top-1/2 hidden h-px w-6 bg-line-strong sm:block" />
              <p className="t-small text-ink">
                {w.who} <span className="text-muted">{w.does}</span>
              </p>
              <p className="t-small text-faint">{w.to}</p>
            </li>
          ))}
        </ul>
      </div>
      <p className="t-small mt-4 text-muted">
        Until one of these happens, the job keeps its escrow and the operator&apos;s open claim. The contract sets no deadline for a ruling.
      </p>
    </Panel>
  );
}

/** A short line before a payout: yellow for an early release, hatched red where a release is written off. */
function Flow({ flow }: { flow?: Exit["flow"] }) {
  return (
    <span
      aria-hidden
      className={cn("mt-[7px] h-1 w-3 shrink-0 rounded-full", flow === "release" ? "bg-accent" : flow === "loss" ? "" : "bg-line-strong")}
      style={flow === "loss" ? LOSS_HATCH : undefined}
    />
  );
}

// ---------------------------------------------------------------- the Safe

const SOURCE_POWERS: Rules["safe"]["powers"] = [
  { function: "setPaused", limit: "Pausing blocks only new risk: new jobs, funding, claims, asks and releases. Every exit and every decline stays open. Unpausing needs the job cap set." },
  { function: "setMaxJobPayment", limit: "The per-job price cap, within 2.00 to 20.00 USDT. Applies at once." },
  { function: "transferAdmin / acceptAdmin", limit: "Two steps; the new admin can accept only after 2 days. Transferring to the current admin cancels." },
  {
    function: "resolveDispute",
    limit:
      "Only on a disputed delivery, and only two outcomes: settle the remaining escrow to the operator with no credit, or refund it to the customer and write off any release. It cannot change amounts or payees, and it cannot rule on a job where the Safe is itself the customer or the operator.",
  },
  { function: "refund", limit: "Only after the deadline and only if the work was never delivered. The money goes only to the customer." },
  { function: "cancel / cancelPosted", limit: "cancel: a job that was never funded; no money moves. cancelPosted: an unclaimed posted job, only after its deadline; the money goes only to the customer." },
];
const SOURCE_CANNOT = [
  "ask for, decline, release or withdraw an early payment",
  "change a job's amounts or payees",
  "edit any Agent ID record",
  "rule on a dispute in a job it is itself a party to, as the customer or the operator",
  "receive tokens from JobVault, unless it is itself a party to a job",
];

/** Two steps on a line, with the wait between them: a small timeline. */
function Steps({ a, gap, b, note }: { a: string; gap: string; b: string; note?: ReactNode }) {
  return (
    <div>
      <div className="flex items-center gap-2">
        <span className="t-mono shrink-0 rounded-tag border border-line-strong px-1.5 py-0.5 text-[11px] text-ink">{a}</span>
        <span aria-hidden className="relative h-px flex-1 bg-line-strong">
          <span className="t-small absolute -top-[9px] left-1/2 -translate-x-1/2 whitespace-nowrap bg-surface px-1.5 leading-[18px] text-faint">{gap}</span>
        </span>
        <span className="t-mono shrink-0 rounded-tag border border-line-strong px-1.5 py-0.5 text-[11px] text-ink">{b}</span>
      </div>
      {note ? <p className="t-small mt-2 text-faint">{note}</p> : null}
    </div>
  );
}

function PowerVisual({ fn, c, live }: { fn: string; c: Consts; live: Rules | null }) {
  const v = live?.jobVault;
  if (/setPaused/.test(fn))
    return (
      <p className="t-small flex items-center gap-2 text-muted">
        <Switch on={!v?.paused} />
        {v ? (v.paused ? "Paused now" : "Open now") : "Starts paused at deployment"}
      </p>
    );
  if (/setMaxJobPayment/.test(fn))
    return (
      <div>
        <PriceTrack price={c.job.jobPrice} planned={!live} />
        <p className="t-small text-faint">
          {live ? "Now" : "At launch"}: {c.job.jobPrice.max.usdt}. Any value from {c.job.jobPrice.min.usdt} to {c.job.jobPrice.hardCeiling.usdt}.
        </p>
      </div>
    );
  if (/transferAdmin/.test(fn))
    return (
      <Steps
        a="transferAdmin"
        gap={duration(c.job.adminTransferDelaySeconds)}
        b="acceptAdmin"
        note={v ? (v.pendingAdmin ? `A handover to ${short(v.pendingAdmin)} is pending, acceptable from ${when(v.pendingAdminAcceptableAt)}.` : "No handover pending now.") : null}
      />
    );
  if (/resolveDispute/.test(fn))
    return (
      <div>
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-ctl border border-line px-3 py-2">
            <p className="t-micro text-faint">Settle</p>
            <p className="t-small mt-1 text-muted">Rest to the operator, no credit</p>
          </div>
          <div className="rounded-ctl border border-line px-3 py-2">
            <p className="t-micro text-faint">Refund</p>
            <p className="t-small mt-1 text-muted">Rest to the customer, release written off</p>
          </div>
        </div>
        {live?.safe.canRuleAsParty === true ? null : (
          <p className="t-small mt-2 flex items-start gap-2 text-faint">
            <X aria-hidden strokeWidth={2} className="mt-0.5 size-3.5 shrink-0" />
            Never on a job where the Safe is the customer or the operator.
          </p>
        )}
      </div>
    );
  if (/^refund/.test(fn))
    return (
      <div aria-hidden>
        <div className="relative flex h-2 gap-0.5 overflow-hidden rounded-full">
          <span className="h-full flex-[3] bg-raised-2" />
          <span className="h-full flex-[2] bg-accent/70" />
        </div>
        <div className="t-small mt-1.5 flex justify-between text-faint">
          <span>Before the deadline: not the Safe</span>
          <span>After, if undelivered</span>
        </div>
      </div>
    );
  if (/cancel/.test(fn))
    return (
      <div className="flex flex-wrap gap-2">
        <Fn>cancel</Fn>
        <Fn>cancelPosted</Fn>
      </div>
    );
  return null;
}

const POWER_ICON: [RegExp, LucideIcon][] = [
  [/setPaused/, Pause],
  [/setMaxJobPayment/, SlidersHorizontal],
  [/transferAdmin/, KeyRound],
  [/resolveDispute/, Gavel],
  [/^refund/, RotateCcw],
  [/cancel/, Ban],
];

function SafeSection({ c, live }: { c: Consts; live: Rules | null }) {
  const ex = useExplorer();
  const powers = live?.safe.powers ?? SOURCE_POWERS;
  const cannot = live?.safe.cannot ?? SOURCE_CANNOT;
  return (
    <section aria-labelledby="safe-h" id="safe" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="safe-h"
        title="What the Safe can and cannot do"
        lead="The team's Safe is JobVault's admin. These are all of its powers, each with the limit the contract puts on it. It does not choose whose jobs can carry an early payment, and as admin it contributes no funds to another customer's job: an early release comes only out of that customer's own escrow. A team wallet, or the Safe itself when it holds an Agent ID, can post or take a job as an ordinary party with its own USDT. A post sent through the Safe is an indirect call, so the proof page does not count it."
        note={
          live ? (
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              Safe <Addr value={live.safe.address} href={ex(live.safe.url)} name="the admin Safe" />
            </span>
          ) : (
            "Signers and threshold are in the owner powers below."
          )
        }
      />
      <div className="mt-8 grid gap-6 md:grid-cols-2 lg:grid-cols-3">
        {powers.map((pw) => {
          const Icon = POWER_ICON.find(([re]) => re.test(pw.function))?.[1] ?? KeyRound;
          return (
            <Panel key={pw.function} as="article" className="flex flex-col p-6">
              <div className="flex items-center gap-3">
                <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-ctl bg-raised text-muted">
                  <Icon strokeWidth={1.75} className="size-4" />
                </span>
                <h3 className="t-mono min-w-0 break-words text-[13px] text-ink">{pw.function}</h3>
              </div>
              <p className="t-small mt-4 text-muted">{pw.limit}</p>
              <div className="mt-auto pt-5">
                <PowerVisual fn={pw.function} c={c} live={live} />
              </div>
            </Panel>
          );
        })}
      </div>
      <Panel className="mt-6 p-6 md:p-8">
        <div className="grid gap-6 md:grid-cols-12">
          <div className="md:col-span-4">
            <h3 className="t-body font-medium text-ink">The Safe cannot</h3>
            <p className="t-small mt-1 text-muted">No function for any of these exists in JobVault. It cannot be upgraded.</p>
          </div>
          <ul className="grid gap-2 sm:grid-cols-2 md:col-span-8">
            {cannot.map((t) => (
              <li key={t} className="t-small flex items-start gap-2.5 rounded-ctl border border-line px-3 py-2.5 text-ink">
                <X aria-hidden strokeWidth={2} className="mt-0.5 size-3.5 shrink-0 text-danger" />
                {cap1(t)}
              </li>
            ))}
          </ul>
        </div>
      </Panel>
    </section>
  );
}

// ---------------------------------------------------------------- pause

const PAUSE_STOPS = ["createJob", "fund", "postJob", "claimJob", "requestAdvance", "releaseAdvance"];
const PAUSE_OPEN = ["declineAdvance", "withdrawAsk", "startWork", "recordExpense", "submitDelivery", "acceptDelivery", "finalizeDelivery", "dispute", "resolveDispute", "refund", "cancel", "cancelPosted"];

function PauseSection({ live }: { live: Rules | null }) {
  const paused = live?.jobVault.paused;
  return (
    <section aria-labelledby="pause-h" id="pause" className="mt-20 scroll-mt-24 md:mt-28">
      <Head
        id="pause-h"
        title="What a pause stops"
        lead="A pause stops new risk only. Every way out of a job stays open, even with JobVault paused and the Agent ID registry unreachable."
        note={
          live ? (
            <span className="inline-flex items-center gap-2 md:justify-end">
              <Switch on={!paused} />
              JobVault is <span className={paused ? "text-danger" : "text-ink"}>{paused ? "paused" : "open"}</span> now
            </span>
          ) : null
        }
      />
      <div className="mt-8 grid gap-6 md:grid-cols-12">
        <Panel className="p-6 md:col-span-5">
          <div className="flex items-center gap-2">
            <Pause aria-hidden strokeWidth={1.75} className="size-4 text-muted" />
            <h3 className="t-body font-medium text-ink">Stops while paused</h3>
          </div>
          <p className="t-small mt-1 text-muted">Money going in, claims, and early payments, because a release is new risk for the customer.</p>
          <div className="mt-5 flex flex-wrap gap-2">
            {PAUSE_STOPS.map((f) => (
              <Fn key={f} off={paused}>
                {f}
              </Fn>
            ))}
          </div>
        </Panel>
        <Panel className="p-6 md:col-span-7">
          <div className="flex items-center gap-2">
            <Check aria-hidden strokeWidth={2} className="size-4 text-muted" />
            <h3 className="t-body font-medium text-ink">Always open</h3>
          </div>
          <p className="t-small mt-1 text-muted">Declining or withdrawing an ask, working, delivering, settling, disputing, refunding and cancelling.</p>
          <div className="mt-5 flex flex-wrap gap-2">
            {PAUSE_OPEN.map((f) => (
              <Fn key={f}>{f}</Fn>
            ))}
          </div>
        </Panel>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- page

function Loading() {
  return (
    <div className="grid gap-6 lg:grid-cols-12 lg:items-start" aria-busy="true" aria-label="Loading JobVault's rules from the Floatline API">
      <Panel className="p-6 md:p-8 lg:col-span-8">
        <div className="skel h-10 w-full max-w-[340px]" />
        <div className="skel mt-8 h-4 w-28" />
        <div className="skel mt-3 h-10 w-48" />
        <div className="skel mt-4 h-3 w-full" />
        <div className="skel mt-8 h-24 w-full" />
        <div className="skel mt-8 h-16 w-full" />
      </Panel>
      <div className="flex flex-col gap-6 lg:col-span-4">
        <Panel className="p-6">
          <div className="skel h-4 w-28" />
          <div className="skel mt-4 h-32 w-full" />
        </Panel>
        <Panel className="p-6">
          <div className="skel h-4 w-24" />
          <div className="skel mt-4 h-32 w-full" />
        </Panel>
      </div>
    </div>
  );
}

const INDEX: { id: string; label: string }[] = [
  { id: "contract", label: "JobVault now" },
  { id: "cap", label: "The cap" },
  { id: "record", label: "Rate and limit" },
  { id: "credit", label: "Credit" },
  { id: "asking", label: "Asking" },
  { id: "claims", label: "Claims" },
  { id: "signers", label: "Who signs" },
  { id: "safe", label: "The Safe" },
  { id: "pause", label: "Pause" },
  { id: "powers", label: "Policies" },
];

/**
 * A compact, app-like head for this page: the title at h2 size, one line, and the sections as links.
 * app/(app)/rules/page.tsx renders it first, instead of PageShell's title and lead.
 */
export function RulesHead() {
  return (
    <header className="pb-8 pt-[104px] md:pb-10 md:pt-[120px]">
      <h1 className="t-h2 text-ink">Rules</h1>
      <p className="t-body mt-2 max-w-[640px] text-muted">
        What JobVault enforces on every job and every Agent ID, who signs each move, and what the team&apos;s Safe can and cannot do. Drawn from the contract&apos;s own constants and read from
        the chain.
      </p>
      <nav aria-label="On this page" className="mt-5">
        <ul className="flex flex-wrap gap-x-1 gap-y-1">
          {INDEX.map((s) => (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                className="t-small inline-flex h-8 items-center rounded-full border border-line px-3 text-muted transition-colors duration-150 hover:border-line-strong hover:text-ink pointer-coarse:h-11"
              >
                {s.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}

const WHAT =
  "JobVault's address, whether it takes new jobs, what a job can cost, the money it holds now and every early release so far, with the Safe's address and any pending admin handover.";

/** Shown in place of the contract card when the API cannot be read: why, and where the rules below come from. */
function FromSource({ problem, message }: { problem: Problem; message: string }) {
  return (
    <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
      <Waiting problem={problem} message={message} what={WHAT} className="lg:col-span-8" />
      <Panel className="p-6 lg:col-span-4">
        <Micro>From the source</Micro>
        <p className="t-small mt-3 text-muted">
          The rules below are drawn from the constants in JobVault&apos;s source, which are fixed in the bytecode. The one exception is the highest job price, which the Safe sets: it is shown
          at its planned launch value. Live values replace them once the API answers.
        </p>
      </Panel>
    </div>
  );
}

export function RulesView() {
  const got = useApi<Rules>("/api/rules", 30000);
  const statsGot = useApi<Stats>("/api/stats", 30000);
  if (!got || got.state === "loading") return <Loading />;
  const live = got.state === "ok" ? got.data : null;
  const stats = statsGot?.state === "ok" ? statsGot.data : null;
  const c = live ? constsOf(live) : SOURCE;
  return (
    <>
      <section id="contract" aria-labelledby="contract-h" className="scroll-mt-24">
        <h2 id="contract-h" className="sr-only">
          JobVault now
        </h2>
        {live ? (
          <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
            <div className="min-w-0 lg:col-span-8">
              <Now r={live} stats={stats} />
            </div>
            <Rail r={live} />
          </div>
        ) : got.state === "problem" ? (
          <FromSource problem={got.problem} message={got.message} />
        ) : null}
      </section>
      <CapSection c={c} formula={live?.formulas.cap} />
      <RecordSection c={c} live={live} />
      <CreditSection c={c} />
      <AskingSection c={c} formula={live?.formulas.release} />
      <ClaimSection c={c} />
      <SignersSection live={live} review={c.job.reviewPeriodSeconds} />
      <SafeSection c={c} live={live} />
      <PauseSection live={live} />
    </>
  );
}

// ---------------------------------------------------------------- policies

const POLICIES = [
  { id: "powers", label: "Owner powers" },
  { id: "disputes", label: "Dispute policy" },
];

/**
 * Where the page turns from rules to documents: the "Policies" heading and their table of contents,
 * sticky beside the text on desktop, a row of two links on phones. The section being read is marked
 * with the 2px "now" bar.
 */
export function PolicyNav({ className }: { className?: string }) {
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    let raf = 0;
    const check = () => {
      raf = 0;
      const line = window.innerHeight * 0.4;
      let at: string | null = null;
      for (const p of POLICIES) {
        const el = document.getElementById(p.id);
        if (el && el.getBoundingClientRect().top <= line) at = p.id;
      }
      setCurrent(at);
    };
    const on = () => {
      if (!raf) raf = requestAnimationFrame(check);
    };
    on();
    window.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
    };
  }, []);
  return (
    <nav aria-labelledby="policies-h" className={cn("lg:sticky lg:top-24 lg:self-start", className)}>
      <h2 id="policies-h" className="t-h3 text-ink">
        Policies
      </h2>
      <p className="t-small mt-1.5 max-w-[240px] text-faint">The rules as written, for the Safe and for disputes.</p>
      <ul className="mt-3 flex gap-6 lg:mt-5 lg:w-[220px] lg:flex-col lg:gap-0 lg:border-l lg:border-line">
        {POLICIES.map((p) => {
          const on = current === p.id;
          return (
            <li key={p.id}>
              <a
                href={`#${p.id}`}
                aria-current={on ? "location" : undefined}
                className={cn(
                  "t-small relative flex h-11 items-center transition-colors duration-150 hover:text-ink lg:-ml-px lg:h-9 lg:pl-4",
                  on ? "text-ink" : "text-muted",
                )}
              >
                {on ? <span aria-hidden className="absolute left-0 top-1/2 hidden h-4 w-0.5 -translate-y-1/2 bg-accent lg:block" /> : null}
                {p.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

