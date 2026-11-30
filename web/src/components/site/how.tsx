"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { buttonClass, Hash, Micro, Money, NetworkChip, Section, SplitHeader, TwoTone, useHealth } from "@/components/ds";
import { identicon } from "@/components/ds/identicon";
import type { Amount, Job, JobDetail, JobsList, Party, Pool, Problem } from "@/lib/api";
import { amountFromWei, short, useApi, whenParts } from "@/lib/api";
import { cn } from "@/lib/utils";

// How it works: one real job, drawn as the path its money took. Four boxes (customer, JobVault,
// FloatPool, operator) and three numbered transactions between them: the customer locks the price,
// the pool advances part of it to the operator, and one settlement repays the pool first and pays the
// operator the rest. The steps beside the drawing carry the same figures in words; choosing one
// lights its path. When the API has no such job, the contract's own worked example stands in,
// labelled as an example.

const WEI = 10n ** 18n;
// FloatPool.MIN_CREDIT_PRINCIPAL: a smaller advance adds no credit. /api/pool gives the deployed
// value (perId.minCreditPrincipal); this is the source value, used until it answers.
const MIN_CREDIT: Amount = amountFromWei(WEI);
// FloatPool.PAIR_CREDIT_CAP: how many repayments one customer can credit to one operator.
const PAIR_CREDIT_CAP = 1;

/**
 * Chains whose transactions a public explorer can show. On the local devnet the API still hands out
 * BscScan URLs, and they would point at transactions that do not exist there, so no link is drawn.
 */
const EXPLORER_CHAINS = new Set([56, 97]);

const big = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : null;
  } catch {
    return null;
  }
};

/** One transaction of the story: its hash, the explorer link when there is a real one, and when it landed. */
type Step = { tx: string; url: string | null; at?: string } | null;

type Story = {
  jobId: string | null;
  price: Amount;
  customer: Party | null;
  operator: Party | null;
  rateBps: number;
  principal: Amount;
  fee: Amount;
  feeBps: number | null;
  /** The advance is exactly price × rate (false when a budget or limit cut it down). */
  fullRate: boolean;
  repaid: Amount;
  net: Amount;
  credit: "earned" | "small" | "pair";
  settledAt: string | null;
  steps: { escrow: Step; advance: Step; settle: Step };
};

type Settled = Job & {
  advance: { status: string; principal: Amount; fee: Amount; rateBps: number };
  settlement: NonNullable<Job["settlement"]>;
};

const isSettledWithAdvance = (j: Job): j is Settled =>
  j.advance.status === "Repaid" && "principal" in j.advance && !!j.settlement?.acceptedByCustomer;

const atFullRate = (j: Settled) => {
  const price = big(j.price);
  const p = big(j.advance.principal);
  return price != null && p != null && (price * BigInt(j.advance.rateBps)) / 10000n === p;
};

/**
 * The job to follow: settled with an accepted delivery and a repaid advance. The list is newest
 * first; prefer one that also added credit and whose advance is the plain price × rate, so every
 * number on the page can be checked by hand.
 */
function pick(jobs: Job[]): Settled | null {
  const ok = jobs.filter(isSettledWithAdvance);
  return (
    ok.find((j) => j.settlement?.creditEarned && atFullRate(j)) ??
    ok.find((j) => j.settlement?.creditEarned) ??
    ok[0] ??
    null
  );
}

function fromChain(j: Settled, d: JobDetail | null, links: boolean, minCredit: Amount): Story {
  const p = big(j.advance.principal);
  const f = big(j.advance.fee);
  const url = (u: string | null | undefined) => (links && u ? u : null);
  const event = (name: string): Step => {
    const e = d?.timeline.find((t) => t.event === name);
    return e ? { tx: e.tx, url: url(e.txUrl), at: e.at } : null;
  };
  const toPool = d?.receipt?.transfers.find((t) => t.toLabel === "FloatPool");
  const toOperator = d?.receipt?.transfers.find((t) => t.toLabel === "Operator");
  const settleTx = d?.receipt?.tx ?? j.endedTx;
  const settledAt = d?.receipt?.at ?? j.endedAt;
  return {
    jobId: j.jobId,
    price: j.price,
    customer: j.customer ?? null,
    operator: j.operator ?? null,
    rateBps: j.advance.rateBps,
    principal: j.advance.principal,
    fee: j.advance.fee,
    feeBps: p && f != null ? Number((f * 10000n) / p) : null,
    fullRate: atFullRate(j),
    repaid: toPool?.amount ?? j.settlement.poolRepaid,
    net: toOperator?.amount ?? j.settlement.operatorNet,
    credit: j.settlement.creditEarned ? "earned" : p != null && p < (big(minCredit) ?? WEI) ? "small" : "pair",
    settledAt,
    steps: {
      escrow: event("JobFunded"),
      advance: event("AdvanceIssued"),
      settle: settleTx ? { tx: settleTx, url: url(d?.receipt?.txUrl ?? j.endedTxUrl), at: settledAt ?? undefined } : null,
    },
  };
}

/** The contract's worked example: a 3.00 USDT job at the starting rate of 50%, fee 2%. */
function example(): Story {
  const price = 3n * WEI;
  const p = (price * 5000n) / 10000n;
  const fee = (p * 200n) / 10000n;
  return {
    jobId: null,
    price: amountFromWei(price),
    customer: null,
    operator: null,
    rateBps: 5000,
    principal: amountFromWei(p),
    fee: amountFromWei(fee),
    feeBps: 200,
    fullRate: true,
    repaid: amountFromWei(p + fee),
    net: amountFromWei(price - p - fee),
    credit: "earned",
    settledAt: null,
    steps: { escrow: null, advance: null, settle: null },
  };
}


/* ---------------------------------------------------------------- the drawing */

type Box = { x: number; y: number; w: number; h: number };
type Edge = { d: string; step: 0 | 1 | 2; pool?: boolean; label: [number, number]; anchor?: "start" | "middle" | "end"; badge: [number, number] };
type Layout = { w: number; h: number; customer: Box; vault: Box; pool: Box; operator: Box; e1: Edge; e2: Edge; e3a: Edge; e3b: Edge };

// Wide: customer, JobVault and operator in a row, the pool under JobVault.
const WIDE: Layout = {
  w: 760,
  h: 440,
  customer: { x: 20, y: 56, w: 180, h: 92 },
  vault: { x: 290, y: 36, w: 180, h: 132 },
  operator: { x: 560, y: 56, w: 180, h: 92 },
  pool: { x: 290, y: 296, w: 180, h: 108 },
  e1: { d: "M200 102 H284", step: 0, label: [242, 84], anchor: "middle", badge: [242, 102] },
  e3b: { d: "M470 102 H554", step: 2, label: [512, 84], anchor: "middle", badge: [512, 102] },
  e3a: { d: "M352 168 V290", step: 2, pool: true, label: [336, 222], anchor: "end", badge: [352, 229] },
  e2: { d: "M470 350 H630 Q650 350 650 330 V154", step: 1, pool: true, label: [560, 332], anchor: "middle", badge: [650, 262] },
};

// Tall, for phones: the three parties stacked on the left, the pool on the right.
const TALL: Layout = {
  w: 340,
  h: 548,
  customer: { x: 12, y: 12, w: 164, h: 84 },
  vault: { x: 12, y: 180, w: 164, h: 120 },
  operator: { x: 12, y: 452, w: 164, h: 84 },
  pool: { x: 200, y: 316, w: 128, h: 104 },
  e1: { d: "M94 96 V174", step: 0, label: [112, 132], anchor: "start", badge: [94, 135] },
  e3b: { d: "M60 300 V446", step: 2, label: [78, 372], anchor: "start", badge: [60, 373] },
  e3a: { d: "M176 240 H244 Q264 240 264 260 V310", step: 2, pool: true, label: [222, 226], anchor: "middle", badge: [264, 276] },
  e2: { d: "M264 420 V474 Q264 494 244 494 H182", step: 1, pool: true, label: [272, 516], anchor: "middle", badge: [264, 452] },
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A wallet's pixel mark, drawn inside the SVG. */
function Face({ address, x, y, size = 28 }: { address: string | null | undefined; x: number; y: number; size?: number }) {
  const { tint, cells } = identicon(address);
  const u = size / 7;
  return (
    <g transform={`translate(${x} ${y})`} shapeRendering="crispEdges">
      <rect width={size} height={size} rx="4" className="fill-[var(--face)]" />
      {cells.map(([cx, cy]) => (
        <rect key={`${cx}-${cy}`} x={(cx + 1) * u} y={(cy + 1) * u} width={u} height={u} fill={tint} />
      ))}
    </g>
  );
}

function BoxShape({ b, lit }: { b: Box; lit: boolean }) {
  return (
    <rect
      x={b.x + 0.5}
      y={b.y + 0.5}
      width={b.w}
      height={b.h}
      rx="12"
      className={cn("fill-surface transition-[stroke] duration-300", lit ? "stroke-line-strong" : "stroke-line")}
    />
  );
}

const MICRO = "fill-faint font-mono text-[10px] font-medium uppercase tracking-[0.08em]";

function PartyBox({ b, role, name, address, note, lit }: { b: Box; role: string; name: string; address: string | null; note: string; lit: boolean }) {
  return (
    <g>
      <BoxShape b={b} lit={lit} />
      <Face address={address} x={b.x + 16} y={b.y + 16} />
      <text x={b.x + 54} y={b.y + 27} className={MICRO}>
        {role}
      </text>
      <text x={b.x + 54} y={b.y + 43} className="fill-ink text-[13px]">
        {clip(name, b.w > 170 ? 15 : 13)}
      </text>
      <text x={b.x + 16} y={b.y + b.h - 16} className="fill-faint text-[12px]">
        {note}
      </text>
    </g>
  );
}

function Flow({
  l,
  s,
  focus,
  run,
  example,
}: {
  l: Layout;
  s: Story;
  focus: number | null;
  run: { step: number; n: number } | null;
  example: boolean;
}) {
  const on = (step: number) => focus == null || focus === step;
  const edges: { e: Edge; amount: string; note: string; n: string }[] = [
    { e: l.e1, amount: s.price.usdt, note: "price", n: "1" },
    { e: l.e2, amount: s.principal.usdt, note: "advance", n: "2" },
    { e: l.e3a, amount: s.repaid.usdt, note: "first", n: "3" },
    { e: l.e3b, amount: s.net.usdt, note: "then", n: "3" },
  ];
  const customer = s.customer?.agentId || (example ? "customer.ai" : "No Agent ID name");
  const operator = s.operator?.agentId || (example ? "operator.ai" : "No Agent ID name");
  const id = `flow-${l.w}`;
  return (
    <svg viewBox={`0 0 ${l.w} ${l.h}`} className="block h-auto w-full" role="img" aria-labelledby={`${id}-t ${id}-d`}>
      <title id={`${id}-t`}>How the money of one job moved</title>
      <desc id={`${id}-d`}>
        {`The customer locked ${s.price.usdt} USDT in JobVault. FloatPool advanced ${s.principal.usdt} USDT to the operator. At settlement JobVault paid FloatPool ${s.repaid.usdt} USDT first, then the operator ${s.net.usdt} USDT.`}
      </desc>
      <defs>
        <marker id={`${id}-ink`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1 L7 4 L1 7" fill="none" className="stroke-muted" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
        <marker id={`${id}-pool`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1 L7 4 L1 7" fill="none" className="stroke-accent" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>

      {edges.map(({ e, amount, note, n }, i) => {
        const lit = on(e.step);
        return (
          <g key={i} className={cn("transition-opacity duration-300", lit ? "opacity-100" : "opacity-25")}>
            <path
              d={e.d}
              fill="none"
              strokeWidth="1.25"
              strokeDasharray={e.pool ? undefined : "1 5"}
              strokeLinecap="round"
              className={e.pool ? "stroke-accent/70" : "stroke-muted"}
              markerEnd={`url(#${id}-${e.pool ? "pool" : "ink"})`}
            />
            {run && run.step === e.step ? (
              <path
                key={run.n}
                d={e.d}
                pathLength={100}
                fill="none"
                strokeWidth="2.5"
                strokeLinecap="round"
                className={cn("flow-pulse", e.pool ? "stroke-accent" : "stroke-ink")}
                style={{ animationDelay: note === "then" ? "500ms" : undefined }}
              />
            ) : null}
            <circle cx={e.badge[0]} cy={e.badge[1]} r="9.5" className={cn("fill-bg", e.pool ? "stroke-accent/70" : "stroke-line-strong")} />
            <text x={e.badge[0]} y={e.badge[1] + 3.5} textAnchor="middle" className={cn("font-mono text-[10px] font-medium", e.pool ? "fill-accent" : "fill-ink")}>
              {n}
            </text>
            <text x={e.label[0]} y={e.label[1]} textAnchor={e.anchor} className="text-[13px] tabular-nums">
              <tspan className={e.pool ? "fill-accent" : "fill-ink"}>{amount}</tspan>
              <tspan dx="5" className="fill-faint text-[11px]">
                {note}
              </tspan>
            </text>
          </g>
        );
      })}

      <PartyBox b={l.customer} role="Customer" name={customer} address={s.customer?.address ?? "customer"} note="funds, then accepts" lit={on(0) || on(2)} />
      <PartyBox b={l.operator} role="Operator" name={operator} address={s.operator?.address ?? "operator"} note="does the work" lit={on(1) || on(2)} />

      <g>
        <BoxShape b={l.vault} lit />
        <text x={l.vault.x + 16} y={l.vault.y + 27} className={MICRO}>
          JobVault
        </text>
        <text x={l.vault.x + 16} y={l.vault.y + 50} className="fill-muted text-[13px]">
          Escrow
        </text>
        <text x={l.vault.x + 16} y={l.vault.y + 88} className="fill-ink text-[28px] tabular-nums" style={{ letterSpacing: "-0.02em" }}>
          {s.price.usdt}
          <tspan dx="6" className="fill-faint text-[12px]" style={{ letterSpacing: 0 }}>
            USDT
          </tspan>
        </text>
        <text x={l.vault.x + 16} y={l.vault.y + l.vault.h - 16} className="fill-faint text-[12px]">
          held until it settles
        </text>
      </g>

      <g>
        <BoxShape b={l.pool} lit={on(1) || on(2)} />
        <text x={l.pool.x + 16} y={l.pool.y + 27} className={MICRO}>
          FloatPool
        </text>
        <text x={l.pool.x + 16} y={l.pool.y + 50} className="fill-muted text-[13px]">
          {l.pool.w > 150 ? "The team's pool" : "Team pool"}
        </text>
        <text x={l.pool.x + 16} y={l.pool.y + 76} className="fill-ink text-[13px] tabular-nums">
          {Math.round(s.rateBps / 100)}% rate
        </text>
        <text x={l.pool.x + 16} y={l.pool.y + l.pool.h - 14} className="fill-faint text-[12px]">
          {l.pool.w > 150 ? "repaid before anyone" : "repaid first"}
        </text>
      </g>
    </svg>
  );
}

/* ---------------------------------------------------------------- the steps */

function StepItem({
  n,
  title,
  children,
  step,
  selected,
  onPick,
  onHover,
}: {
  n: number;
  title: string;
  children: ReactNode;
  step: Step;
  selected: boolean;
  onPick: () => void;
  onHover: (on: boolean) => void;
}) {
  const at = whenParts(step?.at);
  return (
    <li className="relative border-t border-line first:border-t-0">
      {selected ? <span aria-hidden className="absolute -left-px bottom-4 top-4 w-0.5 rounded-full bg-ink lg:-left-6" /> : null}
      <button
        type="button"
        aria-pressed={selected}
        onClick={onPick}
        onPointerEnter={() => onHover(true)}
        onPointerLeave={() => onHover(false)}
        onFocus={() => onHover(true)}
        onBlur={() => onHover(false)}
        className="block w-full py-5 pl-4 text-left focus-visible:-outline-offset-2 lg:pl-0"
      >
        <span className="flex items-baseline gap-3">
          <span className="t-mono text-[12px] text-faint">{n}.0</span>
          <span className={cn("t-h3 transition-colors duration-150", selected ? "text-ink" : "text-muted")}>{title}</span>
        </span>
        <span className="t-body mt-2 block text-muted">{children}</span>
      </button>
      {step ? (
        <p className="-mt-2 flex min-h-8 flex-wrap items-center gap-x-3 pb-4 pl-4 lg:pl-0">
          <Hash value={step.tx} href={step.url} label="transaction hash" />
          {at ? (
            <span className="t-small text-faint">
              {at.day}, {at.time}
            </span>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

const creditNote = (kind: Story["credit"], minCredit: Amount, pairCap: number): string =>
  kind === "earned"
    ? "The acceptance added one credited job to the operator's Agent ID."
    : kind === "small"
      ? `The advance was under ${minCredit.usdt} USDT, so this repayment added no credit.`
      : pairCap === 1
        ? "This customer had already credited this operator once, so this repayment added no credit."
        : `This customer had already credited this operator ${pairCap} times, the most one pair can, so this repayment added no credit.`;

export function HowItWorks() {
  const list = useApi<JobsList>("/api/jobs?status=accepted&limit=20");
  const job = list?.state === "ok" ? pick(list.data.jobs) : null;
  const detail = useApi<JobDetail>(job ? `/api/jobs/${job.jobId}` : null);
  const health = useHealth();
  const links = !!health && EXPLORER_CHAINS.has(health.chainId);
  const pool = useApi<Pool>("/api/pool");
  const minCredit = (pool?.state === "ok" ? pool.data.floatPool.perId?.minCreditPrincipal : null) ?? MIN_CREDIT;
  const pairCap = (pool?.state === "ok" ? pool.data.floatPool.perId?.pairCreditCap : null) ?? PAIR_CREDIT_CAP;

  const loading = !list || list.state === "loading" || (job != null && (!detail || detail.state === "loading"));
  const story = loading ? null : job ? fromChain(job, detail?.state === "ok" ? detail.data : null, links, minCredit) : example();
  const why: Problem | "none" | null = loading || job ? null : list?.state === "problem" ? list.problem : "none";

  // Which step is lit: the one chosen (click) or pointed at (hover, focus); none means all three.
  const [picked, setPicked] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [run, setRun] = useState<{ step: number; n: number } | null>(null);
  const focus = hover ?? picked;
  const play = (step: number) => setRun((r) => ({ step, n: (r?.n ?? 0) + 1 }));

  // The first time the drawing scrolls into view, the three transactions run once in order.
  const ref = useRef<HTMLDivElement>(null);
  const ready = story != null;
  useEffect(() => {
    const el = ref.current;
    if (!el || !ready || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timers: number[] = [];
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        [0, 1, 2].forEach((step, i) => timers.push(window.setTimeout(() => setRun((r) => ({ step, n: (r?.n ?? 0) + 1 })), 300 + i * 1300)));
      },
      { threshold: 0.45 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [ready]);

  const pickStep = (i: number) => {
    setPicked((p) => (p === i ? null : i));
    play(i);
  };
  // Pointing at a step only lights it; a pulse runs again only on a click, so moving the pointer
  // across the list never restarts the drawing.
  const hoverStep = (i: number) => (on: boolean) => setHover(on ? i : null);

  return (
    <Section id="how" label="how-title">
      <SplitHeader
        id="how-title"
        title={<TwoTone a="One job, three states." b="Three transactions." stack />}
        lead="Each step is a transaction that one party confirms in its own wallet: the customer funds, the operator draws, the customer accepts. This site only reads them."
      />

      <div className="mt-12 md:mt-[72px]">
        <Strip story={story} why={why} />
        <div className="grid border-t border-line lg:grid-cols-12 lg:gap-x-6">
          <div ref={ref} className="py-6 lg:col-span-8 lg:py-8">
            <div className="flow-stage overflow-hidden card rounded-frame border border-line bg-surface/60 p-3 sm:p-4 lg:p-5">
              {story ? (
                <>
                  <div className="hidden sm:block">
                    <Flow l={WIDE} s={story} focus={focus} run={run} example={!story.jobId} />
                  </div>
                  <div className="mx-auto max-w-[380px] sm:hidden">
                    <Flow l={TALL} s={story} focus={focus} run={run} example={!story.jobId} />
                  </div>
                </>
              ) : (
                <div aria-hidden className="skel aspect-[340/548] w-full sm:aspect-[760/440]" />
              )}
            </div>
          </div>

          <ol className="lg:col-span-4 lg:border-l lg:border-line lg:py-3 lg:pl-6">
            <StepItem n={1} title="Escrow" step={story?.steps.escrow ?? null} selected={focus === 0} onPick={() => pickStep(0)} onHover={hoverStep(0)}>
              The customer locks {story ? <Money a={story.price} /> : "the price"} in JobVault. It leaves only on settlement or refund.
            </StepItem>
            <StepItem n={2} title="Advance" step={story?.steps.advance ?? null} selected={focus === 1} onPick={() => pickStep(1)} onHover={hoverStep(1)}>
              FloatPool sends the operator {story ? <Money a={story.principal} tone="accent" /> : "part of the price"} to cover the work
              {story ? `, at a ${Math.round(story.rateBps / 100)}% rate` : ""}.
            </StepItem>
            <StepItem n={3} title="Settle" step={story?.steps.settle ?? null} selected={focus === 2} onPick={() => pickStep(2)} onHover={hoverStep(2)}>
              One transaction repays the pool {story ? <Money a={story.repaid} tone="accent" /> : "first"} first, then pays the operator{" "}
              {story ? <Money a={story.net} /> : "the rest"}. {story ? creditNote(story.credit, minCredit, pairCap) : ""}
            </StepItem>
          </ol>
        </div>
      </div>
    </Section>
  );
}

/* ---------------------------------------------------------------- frame */

const WHY: Record<Problem | "none", string> = {
  none: "No settled job with an advance on chain yet.",
  not_deployed: "The contracts are not deployed yet.",
  index_unavailable: "The event index is catching up.",
  unreachable: "The Floatline API is not answering.",
  not_found: "The API returned no jobs.",
  bad_request: "The API refused the lookup.",
  error: "The API answered with an error.",
};

/** The line above the drawing: which job this is, where it was read and the one link to it, or that it is an example. */
function Strip({ story, why }: { story: Story | null; why: Problem | "none" | null }) {
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-6 gap-y-1 pb-3">
      {story?.jobId ? (
        <>
          <Micro>
            Job <span className="normal-case">{short(story.jobId)}</span> <span aria-hidden>·</span> from the event index
          </Micro>
          <div className="flex items-center gap-6">
            <NetworkChip />
            <a
              href={`/job/?id=${story.jobId}#breakdown`}
              className={buttonClass("link", "sm", "inline-flex min-h-11 items-center md:min-h-8")}
              aria-label={`View job ${short(story.jobId)}`}
            >
              View job
            </a>
          </div>
        </>
      ) : story ? (
        <>
          <Micro className="text-muted">
            Example <span aria-hidden>·</span> not on chain
          </Micro>
          {why ? <p className="t-small text-faint">{WHY[why]} These are the contract&apos;s own figures.</p> : null}
        </>
      ) : (
        <Micro>Reading the event index</Micro>
      )}
    </div>
  );
}
