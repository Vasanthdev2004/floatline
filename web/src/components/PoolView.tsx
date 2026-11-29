"use client";

import { ArrowDownToLine, ArrowUpFromLine, ArrowUpRight, BadgeCheck, CircleDollarSign, CornerDownLeft, KeyRound, Lock, Waves, X, type LucideIcon } from "lucide-react";
import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import type { Amount, Loaded, Meta, Pool, PoolHistory, PoolPoint, Problem } from "@/lib/api";
import { ago, share, short, useApi, useNow, when, whenParts } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ActionButton, Copy, Count, Ext, Gate, Leader, Micro, Money, Panel, Pct, useHealth } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";

// /pool: FloatPool as a product screen, read from the API and nothing else. The chart leads: one
// figure at a time (balance, advanced, written off) drawn over time from the pool's own events, with
// the advances tally under it. The rail holds capital now, exposure, losses and the contracts. Then
// the ledger of every event that moved money, the caps against their ceilings and the fixed
// parameters, and the customers whose jobs can draw an advance. The policies follow on the page
// itself (app/(app)/pool/page.tsx).

type Tab = "balance" | "advanced" | "lost";

const TABS: { key: Tab; label: string }[] = [
  { key: "balance", label: "Pool balance" },
  { key: "advanced", label: "Advanced now" },
  { key: "lost", label: "Written off" },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "24 Nov" and "20:35", both UTC. */
const dayOf = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const timeOf = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

/** Basis points of `part` in `whole`, for Pct. */
const bpsOf = (part: Amount, whole: Amount) => Math.round(share(part, whole) * 10000);

/** The explorer link of another address, built the same way the API built the pool's own. */
const addressUrl = (from: string | null | undefined, address: string) => (from ? from.replace(/[^/]+$/, address) : null);

/** Chains with no public explorer: the API still builds bscscan.com links there, and they would open a stranger's account. */
const LOCAL_CHAINS = new Set([31337, 1337]);

/**
 * Explorer links only when the API reads a public chain. Until /health answers, and on the local
 * devnet, every ↗ is left out rather than pointing at an unrelated mainnet address.
 */
function useExplorer() {
  const h = useHealth();
  const on = !!h && !LOCAL_CHAINS.has(h.chainId);
  return (url: string | null | undefined) => (on && url ? url : null);
}

/**
 * A shortened address or hash with copy and the explorer link, each named after what it points at
 * ("Copy FloatPool address", "Open FloatPool on BscScan") so a screen reader can tell them apart.
 * Never wraps.
 */
function Addr({ value, href, name, what = "address", className }: { value: string; href: string | null; name: string; what?: "address" | "hash"; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap", className)}>
      <span className="t-mono mr-1 text-muted" title={value}>
        {short(value)}
      </span>
      <Copy text={value} label={`Copy ${name} ${what}`} />
      <Ext href={href} label={`Open ${name} on BscScan`} />
    </span>
  );
}

function syncedIso(meta: Meta): string | null {
  const t = meta.lastSyncAt;
  if (typeof t === "number") return new Date(t < 1e12 ? t * 1000 : t).toISOString();
  return t ?? null;
}

/** "Synced 12s ago": when the API last read the chain. Ticks on its own so the page does not. */
function Synced({ meta }: { meta: Meta }) {
  const now = useNow(5000);
  const rel = ago(syncedIso(meta), now);
  return (
    <p className="t-small text-faint" title={meta.indexedThrough != null ? `Indexed through block ${meta.indexedThrough}` : undefined}>
      Read from FloatPool and JobVault{rel ? ` · synced ${rel}` : ""}
    </p>
  );
}

function OpenState({ open, what }: { open: boolean; what: string }) {
  return (
    <span className="t-small inline-flex items-center gap-1 whitespace-nowrap text-muted">
      {what} <span className={open ? "text-ink" : "text-danger"}>{open ? "open" : "paused"}</span>
    </span>
  );
}

/** A section title in the data part of the page: sans, 20px, with an optional quiet note beside it. */
function Head({ id, title, note, className }: { id: string; title: ReactNode; note?: ReactNode; className?: string }) {
  return (
    <header className={cn("flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1", className)}>
      <h2 id={id} className="t-h3 text-ink">
        {title}
      </h2>
      {note ? <p className="t-small text-faint">{note}</p> : null}
    </header>
  );
}

/** Who sets a value: the Safe now, or the bytecode for good. */
function Tag({ children }: { children: ReactNode }) {
  return <span className="t-micro shrink-0 rounded-tag border border-line px-1.5 py-1 text-faint">{children}</span>;
}

// ---------------------------------------------------------------- history: series and scales

type PoolEvent = PoolPoint & { rowId: string };
type History = Loaded<PoolHistory & { points: PoolEvent[] }> | null;
type SeriesKey = "capital" | "outstanding" | "writtenOff";
type Node = { t: number; v: number; p: PoolEvent };
type Scale = "time" | "event";

const SERIES: Record<Tab, { key: SeriesKey; danger?: boolean; after: string; empty: string }> = {
  balance: { key: "capital", after: "Pool balance after", empty: "One event so far. The line draws itself from the next one." },
  advanced: { key: "outstanding", after: "Out on advances after", empty: "No advance has been issued yet." },
  lost: { key: "writtenOff", danger: true, after: "Written off after", empty: "Nothing has been written off." },
};

const EVENT: Record<PoolPoint["event"], { label: string; Icon: LucideIcon; tint: string }> = {
  Deposited: { label: "Team deposit", Icon: ArrowDownToLine, tint: "text-info" },
  Withdrawn: { label: "Team withdrawal", Icon: ArrowUpFromLine, tint: "text-muted" },
  AdvanceIssued: { label: "Advance issued", Icon: ArrowUpRight, tint: "text-ink" },
  AdvanceRepaid: { label: "Advance repaid", Icon: CornerDownLeft, tint: "text-good" },
  AdvanceWrittenOff: { label: "Advance written off", Icon: X, tint: "text-danger" },
};

/** The events that moved one figure, oldest first. The first event is kept as the starting value. */
function seriesOf(points: PoolEvent[], k: SeriesKey): Node[] {
  const out: Node[] = [];
  for (const p of points) {
    const v = Number(p[k]?.exact);
    const t = Date.parse(p.at);
    if (Number.isNaN(v) || Number.isNaN(t)) continue;
    if (!out.length || out[out.length - 1].v !== v) out.push({ t, v, p });
  }
  return out;
}

/** A y axis with round ticks. It starts at zero when the figure has been near zero, else just under its lowest value. */
function yAxis(vals: number[]) {
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const zero = min <= max * 0.3;
  const span = max - min || Math.max(1, Math.abs(max) * 0.02);
  const a = zero ? 0 : min - span * 0.3;
  const b = max + span * (zero ? 0.12 : 0.2);
  const raw = (b - a) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  const step = m * mag;
  const lo = zero ? 0 : Math.floor(a / step) * step;
  const hi = Math.ceil(b / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 1e6; v += step) ticks.push(Number(v.toFixed(8)));
  const dp = Math.max(0, Math.min(4, -Math.floor(Math.log10(step)) + (m === 2.5 ? 1 : 0)));
  return { lo, hi, ticks, dp };
}

/** Whole hours or days between two times, at most six of them, labelled "20:00" or "25 Nov". */
function timeTicks(t0: number, t1: number): { t: number; label: string }[] {
  const H = 3600e3;
  const D = 24 * H;
  const steps = [H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D];
  const span = t1 - t0;
  const step = steps.find((x) => span / x <= 6) ?? 30 * D;
  const out: { t: number; label: string }[] = [];
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
    out.push({ t, label: step >= D || new Date(t).getUTCHours() === 0 ? dayOf(t) : timeOf(t) });
  }
  return out;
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

// ---------------------------------------------------------------- history: the chart

const CHART_ID = "pool-history-chart";

/**
 * One figure over time as a step line: it holds its value until the next event moves it. A dot marks
 * each event, the right edge is now, and the tag in the axis gives the value now. Pointing at the
 * chart, or the arrow keys when it has focus, picks the nearest event; the card above reads it out.
 */
function HistoryChart({
  nodes,
  danger,
  now,
  scale,
  active,
  onActive,
  pinned,
  onPin,
  label,
  current,
}: {
  nodes: Node[];
  danger?: boolean;
  now: number;
  scale: Scale;
  active: number | null;
  onActive: (i: number | null) => void;
  pinned: boolean;
  onPin: (i: number | null) => void;
  label: string;
  current: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const gid = useId();
  const H = w && w < 520 ? 220 : 280;
  const n = nodes.length;

  const g = useMemo(() => {
    if (!w || n < 2) return null;
    const M = { t: 18, r: 58, b: 30, l: 3 };
    const pw = w - M.l - M.r;
    const ph = H - M.t - M.b;
    const t0 = nodes[0].t;
    const t1 = Math.max(nodes[n - 1].t, now || 0);
    const span = Math.max(1, t1 - t0);
    const r1 = (x: number) => Math.round(x * 10) / 10;
    const xs = nodes.map((node, j) => r1(M.l + (scale === "event" ? j / n : (node.t - t0) / span) * pw));
    const xEnd = M.l + pw;
    const y = yAxis(nodes.map((node) => node.v));
    const Y = (v: number) => r1(M.t + ph - ((v - y.lo) / (y.hi - y.lo || 1)) * ph);
    const ys = nodes.map((node) => Y(node.v));
    let line = `M${xs[0]} ${ys[0]}`;
    for (let j = 1; j < n; j++) line += `H${xs[j]}V${ys[j]}`;
    line += `H${xEnd}`;
    const base = M.t + ph;
    const area = `${line}V${base}H${xs[0]}Z`;
    // x labels: real hours or days on the time scale; a few evenly spaced events on the event scale.
    const want = Math.min(w < 520 ? 3 : 4, n);
    const xt =
      scale === "event"
        ? Array.from({ length: want }, (_, i) => {
            const j = Math.round((i * (n - 1)) / Math.max(1, want - 1));
            return { x: xs[j], label: `${dayOf(nodes[j].t)}, ${timeOf(nodes[j].t)}`, start: j === 0 };
          })
        : timeTicks(t0, t1).map((t) => ({ x: r1(M.l + ((t.t - t0) / span) * pw), label: t.label, start: false }));
    const minGap = scale === "event" ? 104 : 52;
    const xTicks: typeof xt = [];
    for (const t of xt) {
      if ((!t.start && t.x < M.l + 18) || t.x > xEnd - (scale === "event" ? 96 : 64)) continue;
      if (xTicks.length && t.x - xTicks[xTicks.length - 1].x < minGap) continue;
      xTicks.push(t);
    }
    return { M, pw, xs, ys, xEnd, base, line, area, dp: y.dp, yTicks: y.ticks.map((v) => ({ v, y: Y(v) })), xTicks };
  }, [nodes, n, w, H, now, scale]);

  const pick = (e: ReactPointerEvent<SVGRectElement>) => {
    if (!g || pinned || e.pointerType === "touch") return;
    const box = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
    if (!box) return;
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    let best = 0;
    let dist = Infinity;
    for (let j = 0; j < n; j++) {
      const dx = Math.abs(g.xs[j] - px);
      if (dx < dist || (dx === dist && Math.abs(g.ys[j] - py) <= Math.abs(g.ys[best] - py))) {
        dist = dx;
        best = j;
      }
    }
    if (best !== active) onActive(best);
  };

  const click = (e: MouseEvent<HTMLDivElement>) => {
    if (!g) return;
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    const touch = "pointerType" in e.nativeEvent && e.nativeEvent.pointerType === "touch";
    const radius = touch ? 20 : 12;
    let best: number | null = null;
    let dist = radius;
    // Prefer an event marker where the time scale packs several steps together.
    for (let j = 0; j < n; j++) {
      const d = Math.hypot(g.xs[j] - px, g.ys[j] - py);
      if (d <= dist) {
        dist = d;
        best = j;
      }
    }
    if (best == null) {
      for (let j = 0; j < n; j++) {
        const x = g.xs[j], y = g.ys[j];
        const prevY = g.ys[j - 1] ?? y;
        const nextX = g.xs[j + 1] ?? g.xEnd;
        const horizontal = px >= x && px <= nextX ? Math.abs(y - py) : Infinity;
        const vertical = py >= Math.min(y, prevY) && py <= Math.max(y, prevY) ? Math.abs(x - px) : Infinity;
        const d = Math.min(horizontal, vertical);
        if (d <= dist) {
          dist = d;
          best = j;
        }
      }
    }
    e.currentTarget.focus({ preventScroll: true });
    onPin(best);
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onPin(active ?? n - 1);
      return;
    }
    const at = active ?? n;
    const to =
      e.key === "ArrowRight" ? Math.min(n - 1, at + 1) : e.key === "ArrowLeft" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (to === -1) return;
    e.preventDefault();
    if (pinned) onPin(to);
    else onActive(to);
  };

  const c = danger ? "var(--color-danger)" : "var(--color-accent)";
  const last = n - 1;
  const tagW = Math.max(40, current.length * 6.6 + 12);

  const plot = useMemo(
    () => g && (
      <>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={c} stopOpacity="0.3" />
            <stop offset="1" stopColor={c} stopOpacity="0" />
          </linearGradient>
        </defs>

        {g.yTicks.map((t) => (
          <g key={t.v}>
            <line x1={g.M.l} x2={g.xEnd} y1={t.y} y2={t.y} className={t.y === g.base ? "stroke-line-strong" : "stroke-line"} strokeDasharray={t.y === g.base ? undefined : "2 4"} />
            {Math.abs(t.y - g.ys[last]) > 13 ? (
              <text x={g.xEnd + 10} y={t.y + 4} className="tnum fill-faint text-[11px]">
                {t.v.toFixed(g.dp)}
              </text>
            ) : null}
          </g>
        ))}
        {g.yTicks.some((t) => t.y === g.base) ? null : <line x1={g.M.l} x2={g.xEnd} y1={g.base} y2={g.base} className="stroke-line-strong" />}

        {g.xTicks.map((t) => (
          <g key={t.x}>
            <line x1={t.x} x2={t.x} y1={g.base} y2={g.base + 4} className="stroke-line-strong" />
            <text x={t.x} y={g.base + 19} textAnchor={t.start ? "start" : "middle"} className="tnum fill-faint text-[11px]">
              {t.label}
            </text>
          </g>
        ))}
        <text x={g.xEnd} y={g.base + 19} textAnchor="end" className="fill-muted text-[11px]">
          Now
        </text>

        <path d={g.area} fill={`url(#${gid})`} />
        <path d={g.line} fill="none" stroke={c} strokeWidth="1.75" strokeLinejoin="round" />

        {n <= 80 ? g.xs.map((x, j) => (
          <circle key={j} cx={x} cy={g.ys[j]} r="2.75" fill="var(--color-surface)" stroke={c} strokeWidth="1.5" />
        )) : null}

        {/* now: the end of the line, and its value as a tag in the axis */}
        <circle cx={g.xEnd} cy={g.ys[last]} r="6.5" fill={c} opacity="0.18" />
        <circle cx={g.xEnd} cy={g.ys[last]} r="3.25" fill={c} />
        <rect x={g.xEnd + 7} y={g.ys[last] - 10} width={tagW} height="20" rx="4" fill={c} />
        <text x={g.xEnd + 7 + tagW / 2} y={g.ys[last] + 4} textAnchor="middle" className={cn("tnum text-[11px] font-medium", danger ? "fill-ink" : "fill-accent-ink")}>
          {current}
        </text>
      </>
    ),
    [g, gid, c, last, n, tagW, current, danger],
  );

  return (
    <div
      id={CHART_ID}
      ref={ref}
      role="group"
      aria-roledescription="chart"
      aria-label={`${label} over time, ${plural(n, "change")}. Use the arrow keys to move and Enter or Space to pin. Escape clears the selection. Shift+Tab reaches links for a pinned event.`}
      tabIndex={0}
      onKeyDown={key}
      onClick={click}
      onBlur={() => onActive(null)}
      className="rounded-ctl outline-offset-4"
      style={{ height: H }}
    >
      {g ? (
        <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} className="block select-none overflow-visible touch-pan-y" aria-hidden>
          {plot}
          {active != null ? (
            <>
              <line x1={g.xs[active]} x2={g.xs[active]} y1={g.M.t - 8} y2={g.base} className="stroke-line-strong" />
              <circle cx={g.xs[active]} cy={g.ys[active]} r="4.5" fill={c} />
            </>
          ) : null}
          <rect
            x={g.M.l}
            y={0}
            width={g.pw}
            height={g.base}
            fill="transparent"
            className="cursor-crosshair"
            onPointerMove={pick}
            onPointerLeave={() => {
              if (!pinned) onActive(null);
            }}
          />
        </svg>
      ) : null}
    </div>
  );
}

/** The chart's empty states: loading, a history the API could not give, or too little to draw. Never an invented line. */
function ChartNote({ children, busy }: { children?: ReactNode; busy?: boolean }) {
  if (busy) return <div className="skel h-[220px] w-full sm:h-[280px]" aria-busy="true" aria-label="Loading the pool's history" />;
  return (
    <div className="grid h-[160px] place-items-center rounded-ctl border border-dashed border-line px-6 text-center sm:h-[200px]">
      <p role="status" className="t-small max-w-[420px] text-faint">
        {children}
      </p>
    </div>
  );
}

const HISTORY_WAIT: Record<Problem, string> = {
  not_deployed: "The contracts are not deployed yet, so there is no history to draw.",
  index_unavailable: "The event index is catching up, so the history is not shown yet.",
  unreachable: "The API could not be reached for the pool's history.",
  not_found: "This API does not serve the pool's history yet.",
  bad_request: "The API refused the history request.",
  error: "The API answered the history request with an error.",
};

// ---------------------------------------------------------------- the chart card

/** Advances since the pool opened, counted from the same events the chart draws. */
function Tally({ p, points }: { p: Pool; points: PoolPoint[] }) {
  const of = (name: PoolPoint["event"]) => {
    const rows = points.filter((x) => x.event === name);
    let wei = 0n;
    for (const r of rows) {
      try {
        wei += BigInt(r.amount.wei);
      } catch {
        /* an amount the API did not give is left out */
      }
    }
    const cents = (wei + 5n * 10n ** 15n) / 10n ** 16n;
    return { n: rows.length, usdt: `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}` };
  };
  const issued = of("AdvanceIssued");
  const repaid = of("AdvanceRepaid");
  const lost = of("AdvanceWrittenOff");
  const cells: { key: string; label: ReactNode; value: string; n: number; strong?: boolean }[] = [
    { key: "issued", label: "Issued", value: issued.usdt, n: issued.n },
    { key: "repaid", label: "Repaid", value: repaid.usdt, n: repaid.n },
    {
      key: "lost",
      label: (
        <span className={lost.n ? "text-danger" : undefined}>Written off</span>
      ),
      value: lost.usdt,
      n: lost.n,
    },
    { key: "out", label: "Out now", value: p.floatPool.outstanding.usdt, n: Math.max(0, issued.n - repaid.n - lost.n), strong: true },
  ];
  return (
    <dl className="grid grid-cols-2 border-t border-line md:grid-cols-4" aria-label="Advances since the pool opened">
      {cells.map((c, i) => (
        <div
          key={c.key}
          className={cn("px-6 py-4 md:px-8 md:py-5", i % 2 === 1 && "border-l border-line", i > 1 && "border-t border-line md:border-t-0", i === 2 && "md:border-l md:border-line")}
        >
          <dt className="t-small text-muted">{c.label}</dt>
          <dd className="mt-1.5 flex flex-wrap items-baseline gap-x-2">
            <Money value={c.value} size="md" unit={null} tone={c.strong ? "ink" : "muted"} />
            <span className="t-small whitespace-nowrap text-faint">{plural(c.n, "advance")}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The figure and spacing are kept in the URL (?figure=advanced&by=event), so a view of the chart can be linked. */
function fromUrl<T extends string>(param: string, allowed: readonly T[], fallback: T): T {
  if (typeof window === "undefined") return fallback;
  const v = new URLSearchParams(window.location.search).get(param);
  return allowed.includes(v as T) ? (v as T) : fallback;
}
function toUrl(param: string, value: string, fallback: string) {
  const url = new URL(window.location.href);
  if (value === fallback) url.searchParams.delete(param);
  else url.searchParams.set(param, value);
  window.history.replaceState(window.history.state, "", url);
}
const TAB_KEYS = TABS.map((t) => t.key);
const SCALES: readonly Scale[] = ["time", "event"];
const EVIDENCE_LINK = "t-small text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink";

function Capital({ p, hist, onShowActivity }: { p: Pool; hist: History; onShowActivity: (id: string) => void }) {
  // This card only mounts once the pool has loaded in the browser, so reading the URL here is safe.
  const [tab, setTab] = useState<Tab>(() => fromUrl("figure", TAB_KEYS, "balance"));
  const [picked, setPicked] = useState<Scale | null>(() => fromUrl<Scale | "">("by", ["time", "event", ""], "") || null);
  const [active, setActive] = useState<number | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const now = useNow(30000);
  const f = p.floatPool;

  const points = hist?.state === "ok" ? hist.data.points : null;
  // Spaced by time unless the visitor chose otherwise, or the events come in bursts that a time axis
  // would press into a few pixels (half the gaps under a quarter of the average gap).
  const bursty = useMemo(() => {
    if (!points || points.length < 6) return false;
    const ts = points.map((x) => Date.parse(x.at)).filter((t) => !Number.isNaN(t));
    const gaps = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b);
    const mean = (ts[ts.length - 1] - ts[0]) / gaps.length;
    return mean > 0 && gaps[Math.floor(gaps.length / 2)] < mean / 4;
  }, [points]);
  const scale: Scale = picked ?? (bursty ? "event" : "time");
  const series = SERIES[tab];
  const nodes = useMemo(() => (points ? seriesOf(points, series.key) : []), [points, series.key]);
  const pinnedIndex = pinnedId == null ? -1 : nodes.findIndex(({ p }) => p.rowId === pinnedId);
  const pinned = pinnedIndex >= 0;
  const selected = pinned ? pinnedIndex : active;
  const at = selected == null ? null : nodes[selected];

  const pin = (index: number | null) => {
    setActive(null);
    setPinnedId(index == null ? null : nodes[index]?.p.rowId ?? null);
  };

  const choose = (t: Tab) => {
    setTab(t);
    pin(null);
    toUrl("figure", t, "balance");
  };
  const space = (sc: Scale) => {
    setPicked(sc);
    setActive(null);
    toUrl("by", sc, "");
  };
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = TABS.length;
    const j = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (j < 0) return;
    e.preventDefault();
    choose(TABS[j].key);
    refs.current[j]?.focus();
  };

  const live: Record<Tab, Amount> = { balance: f.capital, advanced: f.outstanding, lost: f.lifetimeWrittenOff };
  const label = TABS.find((t) => t.key === tab)?.label ?? "";
  const count = (name: PoolPoint["event"]) => (points ? points.filter((x) => x.event === name).length : null);
  const issued = count("AdvanceIssued");
  const nLost = count("AdvanceWrittenOff");
  const open = issued != null ? Math.max(0, issued - (count("AdvanceRepaid") ?? 0) - (nLost ?? 0)) : null;
  const first = nodes[0];
  const rest: Record<Tab, string> = {
    balance: first && first.p.capital.usdt !== f.capital.usdt ? `Now. It was ${first.p.capital.usdt} USDT on ${dayOf(first.t)}.` : "Now. Idle cash plus what is out on advances.",
    advanced: open != null ? `Now, on ${plural(open, "open advance")}.` : "Now, on open advances.",
    lost: nLost != null ? `Lifetime, on ${plural(nLost, "advance")} whose ${nLost === 1 ? "job was" : "jobs were"} refunded.` : "Lifetime, on advances whose jobs were refunded.",
  };

  return (
    <Panel className="card-dither overflow-hidden">
      <div className="p-6 md:p-8">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div role="tablist" aria-label="Pool figure" className="flex w-full rounded-ctl border border-line p-1 sm:w-auto">
            {TABS.map((t, i) => {
              const on = t.key === tab;
              return (
                <button
                  key={t.key}
                  ref={(el) => {
                    refs.current[i] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`pool-tab-${t.key}`}
                  aria-selected={on}
                  aria-controls="pool-figure"
                  tabIndex={on ? 0 : -1}
                  onClick={() => choose(t.key)}
                  onKeyDown={(e) => move(e, i)}
                  className={cn(
                    "t-small h-11 flex-1 whitespace-nowrap rounded-tag border px-2 font-medium transition-colors duration-150 sm:h-8 sm:flex-none sm:px-3",
                    on ? "border-line-strong bg-raised text-ink" : "border-transparent text-muted hover:text-ink",
                  )}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <OpenState open={!f.paused} what="New advances" />
            <OpenState open={!p.jobVault.paused} what="New jobs" />
          </div>
        </div>

        <div
          role="tabpanel"
          id="pool-figure"
          aria-labelledby={`pool-tab-${tab}`}
          className="mt-8"
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !at) return;
            e.preventDefault();
            if (e.target instanceof HTMLAnchorElement) document.getElementById(CHART_ID)?.focus({ preventScroll: true });
            pin(null);
          }}
        >
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
            {nodes.length >= 2 ? (
              <div role="group" aria-label="Chart spacing" className="order-last flex rounded-ctl border border-line p-0.5">
                {SCALES.map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    aria-pressed={scale === sc}
                    onClick={() => space(sc)}
                    title={sc === "time" ? "Space the events by when they happened" : "Space the events evenly, to read a busy stretch"}
                    className={cn(
                      "t-small relative h-7 rounded-tag px-2.5 transition-colors duration-150 after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']",
                      scale === sc ? "bg-raised text-ink" : "text-faint hover:text-ink",
                    )}
                  >
                    {sc === "time" ? "By time" : "By event"}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="min-w-0">
              <p className="t-small flex items-center gap-2 text-muted">
                {at ? series.after : label}
              </p>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-2">
                <Money a={at ? at.p[series.key] : live[tab]} size="lg" tone={tab === "lost" ? "danger" : "ink"} />
                {pinned && at ? (
                  <span className="inline-flex flex-wrap items-baseline gap-x-3 gap-y-2">
                    {at.p.jobId ? <a href={`/job/?id=${encodeURIComponent(at.p.jobId)}`} className={EVIDENCE_LINK}>View receipt</a> : null}
                    <a
                      href={`#${at.p.rowId}`}
                      className={EVIDENCE_LINK}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onShowActivity(at.p.rowId);
                      }}
                    >
                      Show in activity
                    </a>
                  </span>
                ) : null}
              </div>
              {/* One line under the figure: the event the pointer is on, or what the figure is now. */}
              <p className="t-small mt-2 flex min-h-5 flex-wrap items-center gap-x-2 text-muted">
                {at ? (
                  <>
                    <span className="tnum whitespace-nowrap text-ink">
                      {dayOf(at.t)}, {timeOf(at.t)} UTC
                    </span>
                    <span aria-hidden className="text-faint">
                      ·
                    </span>
                    <span className="whitespace-nowrap">
                      {EVENT[at.p.event].label} <Money a={at.p.amount} tone="muted" />
                    </span>
                  </>
                ) : (
                  rest[tab]
                )}
              </p>
              <p aria-live="polite" className="sr-only">
                {at ? `${pinned ? "Pinned. " : ""}${whenParts(at.p.at)?.day}, ${whenParts(at.p.at)?.time}: ${EVENT[at.p.event].label}, ${at.p.amount.usdt} USDT. ${series.after}: ${at.p[series.key].usdt} USDT.` : ""}
              </p>
            </div>
          </div>

          <div className="mt-6">
            {!hist || hist.state === "loading" ? (
              <ChartNote busy />
            ) : hist.state === "problem" ? (
              <ChartNote>{HISTORY_WAIT[hist.problem]} The figure above is read from the contract.</ChartNote>
            ) : nodes.length < 2 ? (
              <ChartNote>{nodes.length ? series.empty : "No pool events yet. The chart draws itself from the first deposit and the first advance."}</ChartNote>
            ) : (
              <HistoryChart nodes={nodes} danger={series.danger} now={now} scale={scale} active={at ? selected : null} onActive={setActive} pinned={pinned} onPin={pin} label={label} current={live[tab].usdt} />
            )}
          </div>
        </div>
      </div>

      {points ? <Tally p={p} points={points} /> : null}

      <div className="border-t border-line px-6 py-4 md:px-8">
        <Synced meta={p} />
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- rail

/** Capital now: advanced (yellow) against idle, with a keyed legend. */
function CapitalSplit({ p }: { p: Pool }) {
  const f = p.floatPool;
  const k = share(f.outstanding, f.capital);
  const advBps = bpsOf(f.outstanding, f.capital);
  const legend = [
    { key: "advanced", label: "Advanced", swatch: "bg-accent", a: f.outstanding, bps: advBps },
    { key: "idle", label: "Idle", swatch: "bg-raised-2", a: f.idle, bps: 10000 - advBps },
  ];
  return (
    <>
      <h3 className="t-body font-medium text-ink">Capital now</h3>
      <div role="img" aria-label={`${f.outstanding.usdt} USDT advanced, ${f.idle.usdt} USDT idle`} className="mt-4 flex h-3 gap-0.5 overflow-hidden rounded-full">
        {k > 0 ? <span className="h-full shrink-0 bg-accent" style={{ width: `max(4px, ${(k * 100).toFixed(2)}%)` }} /> : null}
        <span className="h-full flex-1 bg-raised-2" />
      </div>
      <ul className="mt-4">
        {legend.map((l) => (
          <li key={l.key} className="t-small flex items-center gap-2 py-1">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-[2px]", l.swatch)} />
            <span className="text-muted">{l.label}</span>
            <span className="ml-auto inline-flex items-baseline gap-2 whitespace-nowrap">
              <Money a={l.a} />
              <span className="w-11 text-right">
                <Pct bps={l.bps} tone="muted" />
              </span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Rail({ p }: { p: Pool }) {
  const f = p.floatPool,
    v = p.jobVault;
  const ex = useExplorer();
  const k = share(f.exposureUsed, f.caps.maxTotalExposure);
  const contracts: { label: string; name: string; address: string; url: string | null; Icon: LucideIcon }[] = [
    { label: "FloatPool", name: "FloatPool", address: f.address, url: f.url, Icon: Waves },
    { label: "JobVault", name: "JobVault", address: v.address, url: v.url, Icon: Lock },
    ...(p.safe.sameAdminOnBoth
      ? [{ label: "Admin (Safe)", name: "the admin", address: p.safe.address, url: p.safe.url, Icon: KeyRound }]
      : [
          { label: "FloatPool admin", name: "the FloatPool admin", address: f.admin, url: addressUrl(f.url, f.admin), Icon: KeyRound },
          { label: "JobVault admin", name: "the JobVault admin", address: v.admin, url: addressUrl(v.url, v.admin), Icon: KeyRound },
        ]),
    { label: p.token.symbol, name: p.token.symbol, address: p.token.address, url: addressUrl(f.url, p.token.address), Icon: CircleDollarSign },
    { label: "Registry", name: "the Agent ID registry", address: p.registry, url: addressUrl(f.url, p.registry), Icon: BadgeCheck },
  ];
  return (
    <div className="flex flex-col gap-6 lg:col-span-4">
      <Panel className="p-6">
        <CapitalSplit p={p} />

        <div className="mt-6 border-t border-line pt-6">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="t-body font-medium text-ink">Exposure used</h3>
            <span className="whitespace-nowrap text-[14px]">
              <Money a={f.exposureUsed} unit={null} live /> <span className="text-faint">of</span> <Money a={f.caps.maxTotalExposure} tone="muted" />
            </span>
          </div>
          <div
            className="mt-4 h-2 overflow-hidden rounded-full bg-raised-2"
            role="img"
            aria-label={`${f.exposureUsed.usdt} of ${f.caps.maxTotalExposure.usdt} USDT of lifetime exposure used`}
          >
            <div className="h-full rounded-full bg-ink" style={{ width: `max(4px, ${(k * 100).toFixed(2)}%)` }} />
          </div>
          <p className="t-small mt-3 text-faint">Out now plus every loss. A loss uses exposure up for good.</p>
        </div>

        <div className="mt-5 border-t border-line pt-2">
          <Leader
            label={
              <span className="text-danger">Written off, lifetime</span>
            }
          >
            <Money a={f.lifetimeWrittenOff} />
          </Leader>
          <Leader label="First-loss reserve">
            <Money a={f.reserve} />
          </Leader>
          <Leader label="Escrowed in JobVault">
            <Money a={v.escrowed} />
          </Leader>
        </div>
      </Panel>

      <Panel className="p-6">
        <h3 id="contracts" className="t-body font-medium text-ink">
          Contracts
        </h3>
        <ul className="mt-3">
          {contracts.map((c) => (
            // The address never shrinks or wraps; in the narrowest rail (4 columns at 1024px) a long
            // label gives way first and is cut with an ellipsis, its full text in the tooltip.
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
    </div>
  );
}

// ---------------------------------------------------------------- ledger

const SHOWN = 10;
type ActivityHandle = { reveal: (id: string) => void };

function EventCell({ p }: { p: PoolPoint }) {
  const e = EVENT[p.event];
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span aria-hidden className={cn("grid size-7 shrink-0 place-items-center rounded-ctl bg-raised", e.tint)}>
        <e.Icon strokeWidth={1.75} className="size-3.5" />
      </span>
      <span className={cn("truncate text-[14px] leading-5", p.event === "AdvanceWrittenOff" ? "text-danger" : "text-ink")}>{e.label}</span>
    </span>
  );
}

function JobLink({ id }: { id: string | null }) {
  if (!id) {
    return (
      <span className="t-small text-faint">
        <span aria-hidden>—</span>
        <span className="sr-only">No job</span>
      </span>
    );
  }
  return (
    <a
      href={`/job/?id=${id}`}
      title={id}
      className="t-mono text-muted underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:text-ink hover:decoration-ink"
    >
      {short(id)}
    </a>
  );
}

/** Every pool event that moved money, newest first: what happened, on which job, how much, and what was out after it. */
function Activity({ hist, ref }: { hist: History; ref: Ref<ActivityHandle> }) {
  const [all, setAll] = useState(false);
  const [target, setTarget] = useState<{ id: string } | null>(null);
  const ex = useExplorer();
  const now = useNow(30000);
  const points = hist?.state === "ok" ? hist.data.points : null;
  const rows = useMemo(() => (points ? [...points].reverse() : []), [points]);
  const shown = all ? rows : rows.slice(0, SHOWN);
  const th = "t-micro h-9 px-4 font-medium text-faint first:pl-5 last:pr-5";
  const td = "h-14 px-4 align-middle first:pl-5 last:pr-5";
  const txName = (r: PoolPoint) => `the ${EVENT[r.event].label.toLowerCase()} transaction`;

  useImperativeHandle(ref, () => ({
    reveal(id) {
      const index = rows.findIndex((row) => row.rowId === id);
      if (index < 0) return;
      if (index >= SHOWN) setAll(true);
      setTarget({ id });
    },
  }), [rows]);

  useEffect(() => {
    if (!target) return;
    const desktop = document.getElementById(target.id);
    const row = desktop?.getClientRects().length ? desktop : document.getElementById(`${target.id}-mobile`);
    if (!row) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "center" });
    const tint = row.animate(
      [{ backgroundColor: "color-mix(in oklab, var(--color-accent) 12%, transparent)" }, { backgroundColor: "transparent" }],
      { duration: 1200, easing: reduced ? "steps(1, end)" : "ease-out" },
    );
    return () => tint.cancel();
  }, [target]);

  let body: ReactNode;
  if (!hist || hist.state === "loading") {
    body = (
      <div className="mt-6 space-y-2" aria-busy="true" aria-label="Loading the pool's events">
        {[0, 1, 2].map((i) => (
          <div key={i} className="skel h-14" style={{ opacity: 1 - i * 0.25 }} />
        ))}
      </div>
    );
  } else if (hist.state === "problem") {
    body = (
      <Panel className="mt-6 p-6">
        <p role="status" className="t-small text-faint">
          {HISTORY_WAIT[hist.problem]}
        </p>
      </Panel>
    );
  } else if (!rows.length) {
    body = (
      <Panel className="mt-6 p-6">
        <p role="status" className="t-small text-faint">
          No pool events yet. Each deposit, advance, repayment and write-off appears here with its transaction.
        </p>
      </Panel>
    );
  } else {
    body = (
      <div className="mt-6 overflow-hidden card rounded-card border border-line">
        <table className="hidden w-full table-fixed border-collapse md:table">
          <caption className="sr-only">Pool events that moved money, newest first</caption>
          <colgroup>
            <col className="w-[16%]" />
            <col className="w-[24%]" />
            <col className="w-[16%]" />
            <col className="w-[13%]" />
            <col className="w-[14%]" />
            <col className="w-[17%]" />
          </colgroup>
          <thead className="bg-surface">
            <tr>
              <th scope="col" className={cn(th, "text-left")}>
                Time
              </th>
              <th scope="col" className={cn(th, "text-left")}>
                Event
              </th>
              <th scope="col" className={cn(th, "text-left")}>
                Job
              </th>
              <th scope="col" className={cn(th, "text-right")}>
                Amount
              </th>
              <th scope="col" className={cn(th, "text-right")}>
                Out after
              </th>
              <th scope="col" className={cn(th, "text-right")}>
                Transaction
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const t = Date.parse(r.at);
              return (
                <tr id={r.rowId} key={r.rowId} tabIndex={-1} className="border-t border-line transition-colors duration-150 hover:bg-ink/[0.02]">
                  <td className={td}>
                    <span className="t-small tnum whitespace-nowrap text-muted" title={ago(r.at, now) || undefined}>
                      {dayOf(t)}, {timeOf(t)}
                    </span>
                  </td>
                  <td className={td}>
                    <EventCell p={r} />
                  </td>
                  <td className={td}>
                    <JobLink id={r.jobId} />
                  </td>
                  <td className={cn(td, "text-right")}>
                    <Money a={r.amount} tone={r.event === "AdvanceWrittenOff" ? "danger" : "ink"} className="text-[14px]" />
                  </td>
                  <td className={cn(td, "text-right")}>
                    <Money a={r.outstanding} tone="muted" className="text-[14px]" />
                  </td>
                  <td className={cn(td, "text-right")}>
                    <Addr value={r.tx} href={ex(r.txUrl)} name={txName(r)} what="hash" className="-mr-1.5 justify-end" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <ul className="divide-y divide-line md:hidden" aria-label="Pool events that moved money, newest first">
          {shown.map((r) => {
            const t = Date.parse(r.at);
            return (
              <li id={`${r.rowId}-mobile`} key={r.rowId} tabIndex={-1} className="px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <EventCell p={r} />
                  <Money a={r.amount} tone={r.event === "AdvanceWrittenOff" ? "danger" : "ink"} className="text-[14px]" />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pl-10">
                  <span className="t-small tnum whitespace-nowrap text-faint">
                    {dayOf(t)}, {timeOf(t)}
                  </span>
                  <span className="t-small whitespace-nowrap text-faint">
                    Out after <Money a={r.outstanding} tone="muted" />
                  </span>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-3 pl-10">
                  <JobLink id={r.jobId} />
                  <span className="-mr-1.5 inline-flex items-center gap-1">
                    <span className="t-small text-faint">Tx</span>
                    <Addr value={r.tx} href={ex(r.txUrl)} name={txName(r)} what="hash" />
                  </span>
                </div>
              </li>
            );
          })}
        </ul>

        {rows.length > SHOWN ? (
          <div className="flex items-center justify-between gap-4 border-t border-line bg-surface px-4 py-3 md:px-5">
            <p className="t-small text-faint">
              Showing <span className="tnum text-muted">{shown.length}</span> of <span className="tnum text-muted">{rows.length}</span>
            </p>
            <ActionButton size="sm" aria-expanded={all} onClick={() => setAll((x) => !x)}>
              {all ? `Show the newest ${SHOWN}` : `Show all ${rows.length}`}
            </ActionButton>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-labelledby="activity-h" className="mt-14 md:mt-20">
      <Head id="activity-h" title="Pool activity" note={rows.length ? `${plural(rows.length, "event")} that moved money, newest first. Times in UTC.` : undefined} />
      {body}
    </section>
  );
}

// ---------------------------------------------------------------- limits

/** A titled card of rows, tagged with who sets its values. */
function Group({ id, title, tag, note, className, children }: { id: string; title: ReactNode; tag?: string; note?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div role="group" aria-labelledby={id} className={className}>
      <div className="flex items-center justify-between gap-3">
        <h3 id={id} className="t-body font-medium text-ink">
          {title}
        </h3>
        {tag ? <Tag>{tag}</Tag> : null}
      </div>
      <div className="mt-3">{children}</div>
      {note ? <p className="t-small mt-3 text-faint">{note}</p> : null}
    </div>
  );
}

/** One limit as a bar: the filled part is the cap the Safe has set now, the whole bar is the ceiling in the bytecode. */
function CapRow({ label, cap, ceiling }: { label: string; cap: Amount; ceiling: Amount }) {
  const k = share(cap, ceiling);
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="t-small text-muted">{label}</span>
        <span className="whitespace-nowrap text-[14px]">
          <Money a={cap} unit={null} /> <span className="text-faint">of</span> <Money a={ceiling} tone="muted" />
        </span>
      </div>
      <div
        role="img"
        aria-label={`${label}: the cap is ${cap.usdt} USDT now, the ceiling in the bytecode is ${ceiling.usdt} USDT`}
        className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-raised-2"
      >
        <div className="h-full rounded-full bg-ink" style={{ width: `max(4px, ${(k * 100).toFixed(2)}%)` }} />
      </div>
    </div>
  );
}

function Points({ bps, sign }: { bps: number; sign: "+" | "−" }) {
  return (
    <span className="tnum">
      {sign}
      {bps / 100} <span className="text-faint">points</span>
    </span>
  );
}

function Limits({ p }: { p: Pool }) {
  const f = p.floatPool,
    v = p.jobVault,
    id = f.perId,
    q = f.queuedCapRaise;
  const ex = useExplorer();
  const hours = Math.round(v.reviewPeriodSeconds / 3600);
  type Handover = { name: string; to: string | null; at: string | null; url: string | null };
  const handovers = (
    [
      { name: "FloatPool", to: f.pendingAdmin, at: f.pendingAdminAcceptableAt, url: f.url },
      { name: "JobVault", to: v.pendingAdmin, at: v.pendingAdminAcceptableAt, url: v.url },
    ] as Handover[]
  ).filter((h): h is Handover & { to: string } => !!h.to);
  return (
    <section aria-labelledby="limits-h" className="mt-14 md:mt-20">
      <Head id="limits-h" title="Limits and parameters" note="Read from the contracts." />

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Panel className="p-6">
          <Group
            id="caps-now"
            title="Caps against ceilings"
            tag="Safe · bytecode"
            note="Filled: the cap the Safe has set. Whole bar: the ceiling in the bytecode, which no one can raise. Raising a pool cap waits 2 days."
          >
            <CapRow label="One advance" cap={f.caps.maxAdvance} ceiling={f.hardCeilings.maxAdvance} />
            <CapRow label="Lifetime exposure" cap={f.caps.maxTotalExposure} ceiling={f.hardCeilings.maxTotalExposure} />
            <CapRow label="Job price, highest" cap={v.jobPrice.max} ceiling={v.jobPrice.hardCeiling} />
            <div className="mt-1 border-t border-line pt-1">
              {q ? (
                <>
                  <Leader label="Queued raise: one advance">
                    <Money a={q.maxAdvance} />
                  </Leader>
                  <Leader label="Queued raise: lifetime exposure">
                    <Money a={q.maxTotalExposure} />
                  </Leader>
                  <Leader label="Executable from">{when(q.executableAt)}</Leader>
                </>
              ) : (
                <Leader label="Queued cap raise">
                  <span className="text-muted">None queued</span>
                </Leader>
              )}
            </div>
          </Group>
        </Panel>

        <Panel className="p-6">
          <Group id="per-id" title="Every Agent ID" tag="Bytecode" note="A write-off's lost principal never returns to the limit.">
            <Leader label="Starter limit">
              <Money a={id.starterLimit} />
            </Leader>
            <Leader label="Highest limit">
              <Money a={id.maxLimit} />
            </Leader>
            <Leader label="Starting rate">
              <Pct bps={id.startingRateBps} />
            </Leader>
            <Leader label="Each credited job">
              <Points bps={id.stepBps} sign="+" />
            </Leader>
            <Leader label="Each write-off">
              <Points bps={id.penaltyBps} sign="−" />
            </Leader>
            <Leader label="Rate floor">
              <Pct bps={id.floorBps} />
            </Leader>
            <Leader label="Rate cap">
              <Pct bps={id.capBps} />
            </Leader>
            <Leader label="Fee on an advance">
              <Pct bps={id.feeBps} /> <span className="text-faint">of principal</span>
            </Leader>
          </Group>
        </Panel>

        <Panel className="p-6">
          <Group id="jobs-fixed" title="Every job" tag="Bytecode">
            <Leader label="Job price, lowest">
              <Money a={v.jobPrice.min} />
            </Leader>
            <Leader label="Review period">
              <span className="tnum">{hours}</span> <span className="text-faint">hours</span>
            </Leader>
          </Group>
          <Group
            id="admin"
            title="Admin"
            tag="Safe"
            className="mt-6 border-t border-line pt-6"
            note={
              <>
                Signers and threshold are in{" "}
                <a href="#powers" className="text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
                  Owner powers
                </a>
                .
              </>
            }
          >
            <Leader label="Admin">{p.safe.sameAdminOnBoth ? "One address, both contracts" : "Different on each contract"}</Leader>
            {handovers.length ? (
              handovers.map((h) => (
                <div key={h.name}>
                  <Leader label={`${h.name} handover to`}>
                    <Addr value={h.to} href={ex(addressUrl(h.url, h.to))} name={`the pending ${h.name} admin`} />
                  </Leader>
                  <Leader label="Acceptable from">{when(h.at)}</Leader>
                </div>
              ))
            ) : (
              <Leader label="Admin handover">
                <span className="text-muted">None pending</span>
              </Leader>
            )}
          </Group>
        </Panel>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- customers

function Customers({ p }: { p: Pool }) {
  const list = p.advanceEligibleCustomers;
  const ex = useExplorer();
  const th = "t-micro h-9 px-4 text-left font-medium text-faint first:pl-5 last:pr-5";
  const td = "h-14 px-4 align-middle first:pl-5 last:pr-5";
  return (
    <section aria-labelledby="eligible-h" className="mt-14 md:mt-20">
      <Head
        id="eligible-h"
        title={
          <>
            Advance-eligible customers <Count n={list.length} className="ml-1 text-faint" />
          </>
        }
        note="Only jobs for these customers can draw an advance. The Safe approves each one."
      />
      {list.length ? (
        <div className="mt-6 overflow-hidden card rounded-card border border-line">
          <table className="hidden w-full table-fixed border-collapse md:table">
            <caption className="sr-only">Customers whose jobs can draw an advance</caption>
            <colgroup>
              <col className="w-[28%]" />
              <col className="w-[24%]" />
              <col className="w-[24%]" />
              <col className="w-[24%]" />
            </colgroup>
            <thead className="bg-surface">
              <tr>
                <th scope="col" className={th}>
                  Customer
                </th>
                <th scope="col" className={th}>
                  Address
                </th>
                <th scope="col" className={th}>
                  Approved
                </th>
                <th scope="col" className={th}>
                  Approval transaction
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((c) => {
                const name = c.agentId || "this customer";
                return (
                  <tr key={c.address} className="border-t border-line">
                    <td className={td}>
                      <span className="flex min-w-0 items-center gap-3">
                        <Identicon address={c.address} size={24} />
                        <span className={cn("truncate text-[14px] leading-5", c.agentId ? "text-ink" : "text-faint")}>{c.agentId || "No Agent ID name"}</span>
                      </span>
                    </td>
                    <td className={td}>
                      <Addr value={c.address} href={ex(c.url)} name={name} />
                    </td>
                    <td className={td}>
                      <span className="t-small whitespace-nowrap text-muted">{when(c.since)}</span>
                    </td>
                    <td className={td}>
                      <Addr value={c.tx} href={ex(c.txUrl)} name={`the approval of ${name}`} what="hash" />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ul className="divide-y divide-line md:hidden" aria-label="Customers whose jobs can draw an advance">
            {list.map((c) => {
              const name = c.agentId || "this customer";
              return (
                <li key={c.address} className="px-4 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-3">
                      <Identicon address={c.address} size={24} />
                      <span className={cn("truncate text-[14px] leading-5", c.agentId ? "text-ink" : "text-faint")}>{c.agentId || "No Agent ID name"}</span>
                    </span>
                    <span className="t-small shrink-0 text-faint">Approved {whenParts(c.since)?.day}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 pl-9">
                    <Addr value={c.address} href={ex(c.url)} name={name} />
                    <span className="inline-flex items-center gap-2">
                      <span className="t-small text-faint">Tx</span>
                      <Addr value={c.tx} href={ex(c.txUrl)} name={`the approval of ${name}`} what="hash" />
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <Panel className="mt-6 p-6 md:p-8">
          <div role="status">
            <Micro>
              Waiting
            </Micro>
            <h3 className="t-h3 mt-4 text-ink">Waiting for the first approved customer</h3>
            <p className="t-body mt-2 max-w-[620px] text-muted">
              The Safe has not approved any customer yet, so no job can draw an advance. Each approval appears here with its transaction.
            </p>
          </div>
        </Panel>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- page

function Loading() {
  return (
    <div className="grid gap-6 lg:grid-cols-12 lg:items-start" aria-busy="true" aria-label="Loading the pool from the Floatline API">
      <Panel className="p-6 md:p-8 lg:col-span-8">
        <div className="skel h-10 w-full max-w-[340px]" />
        <div className="skel mt-8 h-4 w-28" />
        <div className="skel mt-3 h-10 w-48" />
        <div className="skel mt-3 h-4 w-full max-w-[300px]" />
        <div className="skel mt-6 h-[220px] w-full sm:h-[280px]" />
        <div className="skel mt-8 h-4 w-60" />
      </Panel>
      <div className="flex flex-col gap-6 lg:col-span-4">
        <Panel className="p-6">
          <div className="skel h-4 w-28" />
          <div className="skel mt-4 h-3 w-full" />
          <div className="skel mt-6 h-16 w-full" />
          <div className="skel mt-6 h-24 w-full" />
        </Panel>
        <Panel className="p-6">
          <div className="skel h-4 w-24" />
          <div className="skel mt-4 h-32 w-full" />
        </Panel>
      </div>
    </div>
  );
}

/**
 * A compact, app-like head for this page: the title at h2 size and one line. To use it,
 * app/(app)/pool/page.tsx drops `title` and `lead` from PageShell and renders <PoolHead /> first.
 */
export function PoolHead() {
  return (
    <header className="pb-8 pt-[104px] md:pb-10 md:pt-[120px]">
      <h1 className="t-h2 text-ink">Pool</h1>
      <p className="t-body mt-2 max-w-[600px] text-muted">
        FloatPool is funded only by the team. Its balance, what is out on advances, what was lost, and what the team&apos;s Safe can and cannot do.
      </p>
    </header>
  );
}

export function PoolView() {
  const got = useApi<Pool>("/api/pool", 30000);
  const history = useApi<PoolHistory>("/api/pool/history", 30000);
  const activity = useRef<ActivityHandle>(null);
  const hist = useMemo<History>(() => {
    if (history?.state !== "ok") return history;
    // History is in log order. Use each pool event's position within its transaction as the API omits logIndex.
    const byTx = new Map<string, number>();
    const points = history.data.points.map((p) => {
      const index = byTx.get(p.tx) ?? 0;
      byTx.set(p.tx, index + 1);
      return { ...p, rowId: `pool-activity-${p.tx}-${index}` };
    });
    return { ...history, data: { ...history.data, points } };
  }, [history]);
  return (
    <Gate
      got={got}
      loading={<Loading />}
      what="the pool's balance over time, what is out on advances, lifetime losses, the reserve, every pool event, its caps and ceilings, the customers whose jobs can draw advances, and the contract and admin addresses."
    >
      {(p) => (
        <>
          <section aria-labelledby="capital-h">
            <h2 id="capital-h" className="sr-only">
              Capital and exposure
            </h2>
            <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
              <div className="min-w-0 lg:col-span-8">
                <Capital p={p} hist={hist} onShowActivity={(id) => activity.current?.reveal(id)} />
              </div>
              <Rail p={p} />
            </div>
          </section>
          <Activity hist={hist} ref={activity} />
          <Limits p={p} />
          <Customers p={p} />
        </>
      )}
    </Gate>
  );
}

// ---------------------------------------------------------------- policies

const POLICIES = [
  { id: "powers", label: "Owner powers" },
  { id: "disputes", label: "Dispute policy" },
];

/**
 * Where the page turns from data to documents: the "Policies" heading and their table of contents,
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
