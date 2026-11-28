"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, X } from "lucide-react";
import { iconButtonClass, Micro, Money, Section, SplitHeader, TwoTone, useHealth } from "@/components/ds";
import { identicon } from "@/components/ds/identicon";
import type { Amount, JobDetail, JobsList, Pool, Receipt } from "@/lib/api";
import { short, useApi } from "@/lib/api";
import { cn } from "@/lib/utils";

// What the contracts enforce: four rules from the source of JobVault and FloatPool, each drawn as a
// figure of the rule itself instead of an icon: the check a wallet without an Agent ID cannot pass,
// the ceilings as bars a cap can fill but never cross, a real settlement split in the order the chain
// recorded it, and the switch that stops the ways in while every way out stays open. The drawings
// run once when they scroll into view and again when pointed at; nothing loops.

/** "Agent ID" with a no-break space, so the name never splits across two lines. */
const AGENT_ID = "Agent ID";

/** The demo chain. Its addresses mean nothing on BscScan, so no explorer link is drawn there. */
const LOCAL_CHAIN = 31337;

/** A 44px invisible hit area below md, for the small explorer links (no visual change). */
const HIT = "before:absolute before:content-[''] md:before:hidden";

const MICRO = "fill-faint font-mono text-[10px] font-medium uppercase tracking-[0.08em]";

/** Counts up once when the element first scrolls into view, and again on each `replay()`. */
function useReplay<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        setN((v) => v + 1);
      },
      { threshold: 0.5 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return { ref, n, replay: () => setN((v) => v + 1) };
}

// ---------------------------------------------------------------- one cell

function ContractLink({ href, label }: { href: string; label: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" aria-label={label} title={label} className={cn(iconButtonClass, HIT, "-my-1.5 -mr-1.5 before:-inset-2")}>
      <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5" />
    </a>
  );
}

/** A figure cell: its label, the drawing, then the rule in one title and two lines. */
function Fig({
  n,
  contract,
  link,
  title,
  body,
  className,
  onReplay,
  children,
}: {
  n: string;
  contract: string;
  link?: { href: string | null | undefined; label: string };
  title: string;
  body: ReactNode;
  className?: string;
  onReplay?: () => void;
  children: ReactNode;
}) {
  const id = `fig-${n.replace(".", "-")}`;
  return (
    <article aria-labelledby={id} onPointerEnter={onReplay} className={cn("flex min-w-0 flex-col p-6 md:p-8", className)}>
      <div className="flex min-h-7 items-center justify-between gap-4">
        <Micro>
          FIG {n} · {contract}
        </Micro>
        {link?.href ? <ContractLink href={link.href} label={link.label} /> : null}
      </div>
      <div className="mt-6 flex min-h-[236px] flex-1 flex-col justify-center md:min-h-[272px]">{children}</div>
      <h3 id={id} className="t-h3 mt-8 text-ink">
        {title}
      </h3>
      <p className="t-body mt-2 max-w-[468px] text-muted">{body}</p>
    </article>
  );
}

function Face({ seed, x, y, size = 28 }: { seed: string | null; x: number; y: number; size?: number }) {
  const { tint, cells } = identicon(seed);
  const u = size / 7;
  return (
    <g transform={`translate(${x} ${y})`} shapeRendering="crispEdges">
      <rect width={size} height={size} rx="4" className="fill-[var(--face)]" />
      {(seed ? cells : [[1, 1], [3, 1], [2, 3]]).map(([cx, cy]) => (
        <rect key={`${cx}-${cy}`} x={(cx + 1) * u} y={(cy + 1) * u} width={u} height={u} fill={seed ? tint : "#566070"} />
      ))}
    </g>
  );
}

// ---------------------------------------------------------------- 1.1 the check

// Two drawings of the same check: wide from sm up, compact on phones so the type stays readable.
type GateLayout = { w: number; boxW: number; gate: number; pass: string; stop: string; target: { x: number; w: number }; revertX: number; has: string; lands: string; err: string };
const GATE_WIDE: GateLayout = {
  w: 524,
  boxW: 184,
  gate: 263,
  pass: "M184 62 H300 Q320 62 320 82 V105 Q320 125 340 125 H352",
  stop: "M184 190 H250",
  target: { x: 352.5, w: 171 },
  revertX: 288,
  has: `holds an ${AGENT_ID}`,
  lands: "job, funding, advance",
  err: "AgentIdRequired(caller)",
};
const GATE_COMPACT: GateLayout = {
  w: 336,
  boxW: 148,
  gate: 176,
  pass: "M148 62 H238 Q258 62 258 82 V92",
  stop: "M148 190 H164",
  target: { x: 198.5, w: 137 },
  revertX: 198,
  has: `has an ${AGENT_ID}`,
  lands: "job, advance",
  err: "AgentIdRequired",
};

function GateDrawing({ n, l }: { n: number; l: GateLayout }) {
  const id = `fig11-${l.w}`;
  const g = l.gate;
  return (
    <svg viewBox={`0 0 ${l.w} 252`} className="block h-auto w-full" role="img" aria-labelledby={`${id}-t ${id}-d`}>
      <title id={`${id}-t`}>The Agent ID check</title>
      <desc id={`${id}-d`}>
        A call from a wallet that holds an Agent ID passes the check and reaches JobVault and FloatPool. The same call from a wallet without one is reverted with
        AgentIdRequired.
      </desc>
      <defs>
        <marker id={`${id}-arrow`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M1 1 L7 4 L1 7" fill="none" className="stroke-muted" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>

      {/* the two paths, under the gate */}
      <path d={l.pass} fill="none" className="stroke-muted" strokeWidth="1.25" markerEnd={`url(#${id}-arrow)`} />
      <path d={l.stop} fill="none" className="stroke-line-strong" strokeWidth="1.25" strokeDasharray="1 5" strokeLinecap="round" />
      {n ? (
        <g key={n}>
          <path d={l.pass} pathLength={100} fill="none" strokeWidth="2.5" strokeLinecap="round" className="flow-pulse stroke-ink" />
          <path d={l.stop} pathLength={100} fill="none" strokeWidth="2.5" strokeLinecap="round" className="flow-pulse stroke-danger" style={{ animationDelay: "700ms", animationDuration: "600ms" }} />
        </g>
      ) : null}

      {/* the gate */}
      <rect x={g - 8.5} y="8.5" width="17" height="235" rx="8.5" className="fill-raised stroke-line-strong" />
      <text transform={`translate(${g + 3.5} 126) rotate(-90)`} textAnchor="middle" className={MICRO}>
        {AGENT_ID} check
      </text>
      <circle cx={g} cy="62" r="10" className="fill-bg stroke-good" />
      <path d={`M${g - 4.5} 62.2 l3.2 3.2 l5.8 -6.2`} fill="none" className="stroke-good" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={g} cy="190" r="10" className="fill-bg stroke-danger" />
      <path d={`M${g - 3.8} 186.2 l7.6 7.6 M${g + 3.8} 186.2 l-7.6 7.6`} fill="none" className="stroke-danger" strokeWidth="1.6" strokeLinecap="round" />

      {/* the callers */}
      <rect x="0.5" y="32.5" width={l.boxW} height="59" rx="12" className="fill-surface stroke-line-strong" />
      <Face seed="0x70997970c51812dc3a010c7d01b50e0d17dc79c8" x={12} y={48} />
      <text x="48" y="58" className={MICRO}>
        Wallet
      </text>
      <text x="48" y="75" className="fill-ink text-[13px]">
        {l.has}
      </text>

      <rect x="0.5" y="160.5" width={l.boxW} height="59" rx="12" className="fill-surface stroke-line" />
      <Face seed={null} x={12} y={176} />
      <text x="48" y="186" className={MICRO}>
        Wallet
      </text>
      <text x="48" y="203" className="fill-muted text-[13px]">
        no {AGENT_ID}
      </text>

      {/* where a call that passes lands */}
      <rect x={l.target.x} y="95.5" width={l.target.w} height="60" rx="12" className="fill-surface stroke-line-strong" />
      <text x={l.target.x + 14} y="120" className={MICRO}>
        {l.w > 400 ? "JobVault · FloatPool" : "The contracts"}
      </text>
      <text x={l.target.x + 14} y="139" className="fill-ink text-[13px]">
        {l.lands}
      </text>

      {/* what a call that fails gets */}
      <text x={l.revertX} y="186" className="fill-danger font-mono text-[12px]">
        reverted
      </text>
      <text x={l.revertX} y="204" className="fill-faint font-mono text-[12px]">
        {l.err}
      </text>
    </svg>
  );
}

function GateFigure({ n }: { n: number }) {
  return (
    <>
      <div className="hidden sm:block">
        <GateDrawing n={n} l={GATE_WIDE} />
      </div>
      <div className="sm:hidden">
        <GateDrawing n={n} l={GATE_COMPACT} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- 1.2 the ceilings

// The ceilings are constants in the source. The fill is the cap the admin has set under each one now,
// read from the contracts through the API; the hatched end is what no transaction can reach.
const CEILINGS: { label: string; constant: string; value: number; live: (p: Pool) => Amount }[] = [
  { label: "Total exposure", constant: "HARD_MAX_TOTAL_EXPOSURE", value: 100, live: (p) => p.floatPool.caps.maxTotalExposure },
  { label: "One advance", constant: "HARD_MAX_ADVANCE", value: 10, live: (p) => p.floatPool.caps.maxAdvance },
  { label: "One job", constant: "MAX_JOB_PAYMENT", value: 20, live: (p) => p.jobVault.jobPrice.max },
];

const whole = (a: Amount) => (a.usdt.endsWith(".00") ? a.usdt.slice(0, -3) : a.usdt);

type PoolRead = { state: "loading" } | { state: "problem" } | { state: "ok"; pool: Pool };

function CeilingsFigure({ read, n }: { read: PoolRead; n: number }) {
  return (
    <div className="space-y-6">
      {CEILINGS.map((c, i) => {
        const live = read.state === "ok" ? c.live(read.pool) : null;
        const share = live ? Math.min(1, (Number(live.usdt) || 0) / c.value) : 0;
        return (
          <div key={c.constant}>
            <div className="flex items-baseline justify-between gap-4">
              <p className="text-[14px] leading-5 text-ink">{c.label}</p>
              <p className="text-[14px] leading-5">
                <span className="sr-only">bytecode ceiling </span>
                <Money value={String(c.value)} />
              </p>
            </div>
            <div aria-hidden className="mt-2.5 flex h-3 items-stretch">
              <div className="relative flex-1 overflow-hidden rounded-l-full bg-raised-2">
                <div
                  key={n}
                  className="bar-grow h-full rounded-l-full bg-ink/85"
                  style={{ width: `${share * 100}%`, animationDelay: `${i * 120}ms` }}
                />
              </div>
              <div className="w-px bg-ink" />
              <div className="calc-ceiling w-9 rounded-r-full" />
            </div>
            <div className="mt-2 flex items-baseline justify-between gap-4 text-[12px] leading-4 text-faint">
              <p>
                {read.state === "ok" && live ? (
                  <>
                    Cap set to <span className="tnum text-muted">{whole(live)}</span> now
                  </>
                ) : read.state === "loading" ? (
                  <span aria-hidden className="skel inline-block h-2.5 w-24 align-middle" />
                ) : (
                  "Live cap not available"
                )}
              </p>
              <p className="t-mono text-[11px]">{c.constant}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- 1.3 the waterfall

type Settled = { state: "loading" } | { state: "none" } | { state: "ok"; job: JobDetail; receipt: Receipt };

/** The newest accepted job whose advance was repaid, with its settlement receipt. */
function useSettled(): Settled {
  const list = useApi<JobsList>("/api/jobs?status=accepted&limit=20");
  const pick =
    list?.state === "ok"
      ? list.data.jobs.find((j) => j.advance.status === "Repaid" && j.settlement && j.settlement.operatorNet.wei !== "0")
      : undefined;
  const detail = useApi<JobDetail>(pick ? `/api/jobs/${pick.jobId}` : null);
  if (!list || list.state === "loading") return { state: "loading" };
  if (list.state === "problem" || !pick) return { state: "none" };
  if (!detail || detail.state === "loading") return { state: "loading" };
  if (detail.state === "problem") return { state: "none" };
  const r = detail.data.receipt;
  if (!r || r.poolPaidFirst !== true || r.transfers.length < 2) return { state: "none" };
  return { state: "ok", job: detail.data, receipt: r };
}

function WaterfallFigure({ n }: { n: number }) {
  const got = useSettled();
  if (got.state === "loading") return <div aria-busy="true" aria-label="Loading a settled job from the Floatline API" className="skel aspect-[524/252] w-full" />;

  // Without a settled job on chain, the contract's worked example: 3.00 USDT at the starting 50% rate.
  const live = got.state === "ok";
  const price = live ? got.job.price.usdt : "3.00";
  const toPool = live ? got.receipt.transfers[0].amount.usdt : "1.53";
  const toOperator = live ? got.receipt.transfers[1].amount.usdt : "1.47";
  const logs = live ? got.receipt.transfers.map((t) => t.logIndex) : null;
  const p = Math.min(0.9, Math.max(0.1, (Number(toPool) || 0) / (Number(price) || 1)));

  const caption = (
    <p className="mt-3 text-[12px] leading-4 text-faint">
      {live ? (
        <>
          Job{" "}
          <a
            href={`/job/?id=${got.job.jobId}`}
            title={got.job.jobId}
            className="t-mono text-[12px] text-muted underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:text-ink hover:decoration-ink"
          >
            {short(got.job.jobId)}
          </a>
          {logs ? `, logs ${logs[0]} and ${logs[1]} of its settlement transaction.` : "."}
        </>
      ) : (
        "Example, not on chain: a 3.00 USDT job at the starting 50% rate."
      )}
    </p>
  );

  return (
    <div>
      <div className="hidden sm:block">
        <Split w={524} x0={150} x1={362} price={price} toPool={toPool} toOperator={toOperator} p={p} n={n} side />
      </div>
      <div className="sm:hidden">
        <p className="mb-3 flex items-baseline gap-2">
          <span className="t-micro text-faint">JobVault</span>
          <span className="text-[20px] leading-none tracking-[-0.02em] text-ink tabular-nums">{price}</span>
          <span className="text-[12px] text-faint">USDT in escrow</span>
        </p>
        <Split w={336} x0={0} x1={156} price={price} toPool={toPool} toOperator={toOperator} p={p} n={n} />
      </div>
      {caption}
    </div>
  );
}

/** The split itself: the escrowed price on the left, the two payees on the right, pool first. */
function Split({
  w,
  x0,
  x1,
  price,
  toPool,
  toOperator,
  p,
  n,
  side,
}: {
  w: number;
  x0: number;
  x1: number;
  price: string;
  toPool: string;
  toOperator: string;
  p: number;
  n: number;
  side?: boolean;
}) {
  const top = 26;
  const h = 200;
  const split = top + h * p;
  const gap = 14;
  const rPool = [top, top + (h - gap) * p];
  const rOp = [rPool[1] + gap, top + h];
  const l = x0 + 12;
  const c = (l + x1) / 2;
  const band = (l0: number, l1: number, r0: number, r1: number) => `M${l} ${l0} C${c} ${l0} ${c} ${r0} ${x1} ${r0} L${x1} ${r1} C${c} ${r1} ${c} ${l1} ${l} ${l1} Z`;
  const mid = (l0: number, l1: number, r0: number, r1: number) => `M${l} ${(l0 + l1) / 2} C${c} ${(l0 + l1) / 2} ${c} ${(r0 + r1) / 2} ${x1} ${(r0 + r1) / 2}`;
  const poolMid = (rPool[0] + rPool[1]) / 2;
  const opMid = (rOp[0] + rOp[1]) / 2;
  const tx = x1 + 26;
  const id = `fig13-${w}`;

  return (
    <svg viewBox={`0 0 ${w} 252`} className="block h-auto w-full" role="img" aria-labelledby={`${id}-t ${id}-d`}>
      <title id={`${id}-t`}>One settlement, split in order</title>
      <desc id={`${id}-d`}>{`Of ${price} USDT in escrow, JobVault pays FloatPool ${toPool} USDT first, then the operator ${toOperator} USDT.`}</desc>

      <path d={band(top, split, rPool[0], rPool[1])} className="fill-accent/20" />
      <path d={band(split, top + h, rOp[0], rOp[1])} className="fill-ink/[0.07]" />
      {n ? (
        <g key={n}>
          <path d={mid(top, split, rPool[0], rPool[1])} pathLength={100} fill="none" strokeWidth="2.5" strokeLinecap="round" className="flow-pulse stroke-accent" />
          <path d={mid(split, top + h, rOp[0], rOp[1])} pathLength={100} fill="none" strokeWidth="2.5" strokeLinecap="round" className="flow-pulse stroke-ink" style={{ animationDelay: "800ms" }} />
        </g>
      ) : null}

      <rect x={x0} y={top} width="12" height={split - top} rx="2" className="fill-accent" />
      <rect x={x0} y={split} width="12" height={top + h - split} rx="2" className="fill-ink/70" />
      <rect x={x1} y={rPool[0]} width="12" height={rPool[1] - rPool[0]} rx="2" className="fill-accent" />
      <rect x={x1} y={rOp[0]} width="12" height={rOp[1] - rOp[0]} rx="2" className="fill-ink/70" />

      {side ? (
        <>
          <text x="0" y="112" className={MICRO}>
            JobVault
          </text>
          <text x="0" y="146" className="fill-ink text-[28px] tabular-nums" style={{ letterSpacing: "-0.02em" }}>
            {price}
          </text>
          <text x="0" y="166" className="fill-faint text-[12px]">
            USDT in escrow
          </text>
        </>
      ) : null}

      <circle cx={tx + 10} cy={poolMid - 12} r="9.5" className="fill-bg stroke-accent/70" />
      <text x={tx + 10} y={poolMid - 8.5} textAnchor="middle" className="fill-accent font-mono text-[10px] font-medium">
        1
      </text>
      <text x={tx + 28} y={poolMid - 8} className="fill-ink text-[13px]">
        FloatPool
      </text>
      <text x={tx} y={poolMid + 16} className="fill-accent text-[18px] tabular-nums">
        {toPool}
        <tspan dx="6" className="fill-faint text-[11px]">
          advance + fee
        </tspan>
      </text>

      <circle cx={tx + 10} cy={opMid - 12} r="9.5" className="fill-bg stroke-line-strong" />
      <text x={tx + 10} y={opMid - 8.5} textAnchor="middle" className="fill-ink font-mono text-[10px] font-medium">
        2
      </text>
      <text x={tx + 28} y={opMid - 8} className="fill-ink text-[13px]">
        Operator
      </text>
      <text x={tx} y={opMid + 16} className="fill-ink text-[18px] tabular-nums">
        {toOperator}
        <tspan dx="6" className="fill-faint text-[11px]">
          the rest
        </tspan>
      </text>
    </svg>
  );
}

// ---------------------------------------------------------------- 1.4 the switch

// What a pause stops (each reverts with EnforcedPause) and what it never touches.
const WAYS_IN = ["JobVault.createJob(…)", "JobVault.fund(…)", "FloatPool.requestAdvance(…)", "FloatPool.deposit(…)"];
const WAYS_OUT = ["JobVault.acceptDelivery(…)", "JobVault.finalizeDelivery(…)", "JobVault.refund(…)", "JobVault.cancel(…)"];

function Lane({ fn, blocked }: { fn: string; blocked: boolean }) {
  return (
    <li className="flex h-8 items-center gap-2.5">
      <span
        className={cn(
          "grid size-[18px] shrink-0 place-items-center rounded-full border transition-colors duration-200",
          blocked ? "border-danger/60 text-danger" : "border-good/60 text-good",
        )}
      >
        {blocked ? <X aria-hidden strokeWidth={2.25} className="size-2.5" /> : <Check aria-hidden strokeWidth={2.25} className="size-2.5" />}
      </span>
      <code className={cn("t-mono min-w-0 truncate text-[12px] transition-colors duration-200", blocked ? "text-faint" : "text-ink")}>{fn}</code>
      <span className="sr-only">{blocked ? ", stopped" : ", open"}</span>
    </li>
  );
}

function PauseFigure() {
  const [paused, setPaused] = useState(true);
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line pb-4">
        <button
          type="button"
          role="switch"
          aria-checked={paused}
          aria-label="Pause the contracts in this drawing"
          onClick={() => setPaused((v) => !v)}
          className="group inline-flex min-h-11 items-center gap-3"
        >
          <span
            className={cn(
              "relative h-6 w-11 rounded-full border transition-colors duration-200",
              paused ? "border-danger/50 bg-danger/20" : "border-line-strong bg-raised",
            )}
          >
            <span
              className={cn(
                "absolute left-[3px] top-[3px] size-4 rounded-full transition-transform duration-200 ease-out",
                paused ? "translate-x-5 bg-danger" : "bg-ink",
              )}
            />
          </span>
          <span className="text-[14px] leading-5 text-ink">{paused ? "Paused" : "Running"}</span>
        </button>
        <p className="text-[12px] leading-4 text-faint">Flip the switch. Nothing here touches the chain.</p>
      </div>

      <div className="mt-4 grid gap-x-6 gap-y-4 sm:grid-cols-2" aria-live="polite">
        <div>
          <p className="t-micro text-faint">Ways in</p>
          <ul className="mt-2">
            {WAYS_IN.map((fn) => (
              <Lane key={fn} fn={fn} blocked={paused} />
            ))}
          </ul>
          <p className={cn("t-mono mt-1 h-4 text-[11px] transition-opacity duration-200", paused ? "text-danger opacity-100" : "opacity-0")} aria-hidden={!paused}>
            reverted: EnforcedPause()
          </p>
        </div>
        <div>
          <p className="t-micro text-faint">Ways out</p>
          <ul className="mt-2">
            {WAYS_OUT.map((fn) => (
              <Lane key={fn} fn={fn} blocked={false} />
            ))}
          </ul>
          <p className="t-mono mt-1 h-4 text-[11px] text-faint">never read the pause flag</p>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the section

export function Enforced() {
  const got = useApi<Pool>("/api/pool");
  const health = useHealth();
  // Explorer links only where the addresses are real on BscScan: never on the local demo chain,
  // and not until /health has said which chain this is.
  const explorer = !!health && health.chainId !== LOCAL_CHAIN;
  const read: PoolRead = !got || got.state === "loading" ? { state: "loading" } : got.state === "problem" ? { state: "problem" } : { state: "ok", pool: got.data };
  const pool = read.state === "ok" ? read.pool : null;
  const vault = { href: explorer ? pool?.jobVault.url : null, label: "JobVault on BscScan" };
  const floatPool = { href: explorer ? pool?.floatPool.url : null, label: "FloatPool on BscScan" };
  const { ref, n, replay } = useReplay<HTMLDivElement>();

  return (
    <Section id="enforced" label="enforced-title">
      <SplitHeader
        id="enforced-title"
        title={<TwoTone a="Enforced in code." b="Not in a policy." stack />}
        lead="Each rule below is code in JobVault and FloatPool. Neither contract can be upgraded, and no admin setting turns a rule off."
      />

      <div ref={ref} className="mt-12 grid overflow-hidden card rounded-frame border border-line md:mt-18 lg:grid-cols-2">
        <Fig
          n="1.1"
          contract="JobVault + FloatPool"
          link={vault}
          title={`No ${AGENT_ID}, no job, no advance`}
          body={`A wallet without an ${AGENT_ID} cannot create a job, fund one or draw an advance. The two parties must hold different ${AGENT_ID}s.`}
          className="border-b border-line lg:border-r"
          onReplay={replay}
        >
          <GateFigure n={n} />
        </Fig>
        <Fig
          n="1.2"
          contract="FloatPool + JobVault"
          link={floatPool}
          title="Ceilings fixed in the bytecode"
          body="Constants, so no transaction can raise them. Exposure is what is out plus every write-off, so losses use it up for good."
          className="border-b border-line"
          onReplay={replay}
        >
          <CeilingsFigure read={read} n={n} />
        </Fig>
        <Fig
          n="1.3"
          contract="JobVault"
          link={vault}
          title="The pool is repaid first"
          body="On settlement the advance and its 2% fee go to FloatPool, then the operator gets the rest, in the same transaction."
          className="border-b border-line lg:border-b-0 lg:border-r"
          onReplay={replay}
        >
          <WaterfallFigure n={n} />
        </Fig>
        <Fig
          n="1.4"
          contract="JobVault + FloatPool"
          link={vault}
          title="A pause never blocks an exit"
          body={`A pause stops new jobs, funding, advances and deposits, nothing else. Settling, refunding and cancelling keep working.`}
        >
          <PauseFigure />
        </Fig>
      </div>
    </Section>
  );
}
