"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { buttonClass, Hash, Micro, Money, NetworkChip, Pct, Section, SplitHeader, TwoTone, useHealth } from "@/components/ds";
import { identicon, Identicon } from "@/components/ds/identicon";
import type {
  Amount,
  AskMove,
  CreditChange,
  CustomerRecord,
  DeclineMove,
  JobDetail,
  JobsList,
  LimitedBy,
  Note,
  OperatorRecord,
  Party,
  Problem,
  ReleaseMove,
  Rules,
  ThreadEntry,
  ThreadMove,
  ThreadSystem,
  WalkAway,
} from "@/lib/api";
import { amountFromWei, atChainTime, chainTime, short, useApi, useDocument, useNow, whenParts } from "@/lib/api";
import { earliestRefund, isMove, limitedByTag, moveTitle, NOTE_HASH_MISMATCH, NOTE_STATUS, systemLine, walkAwaySentence, type EarliestRefundRule } from "@/lib/negotiation";
import { cn } from "@/lib/utils";

// Two sections of the home page, both about the early payment.
//
// HowItWorks: one real job, drawn as the path its money took. Three boxes (customer, JobVault,
// operator) and four numbered moves between them: the customer escrows the price, the operator asks
// for part of it early (no money moves), the customer releases it, and the job either settles (the
// rest to the operator) or is refunded (what is left back to the customer; the released part is
// written off against the operator's Agent ID). A switch shows each ending on its own real job. The
// steps beside the drawing carry the same figures in words; choosing one lights its path. When the
// API has no such job, the contract's own worked example stands in, labelled as an example.
//
// Negotiation: the ask and answer itself, from the live API's most telling negotiated job (a decline
// with a suggestion and then a release, when there is one): the escrow bar with the cap the record
// allowed, the two Agent ID records side by side, the thread of moves with their hash-checked notes,
// and the receipt that adds up to the price. Without such a job, a labelled example.

const WEI = 10n ** 18n;

/**
 * Chains whose transactions a public explorer can show. On the local devnet the API still hands out
 * BscScan URLs, and they would point at transactions that do not exist there, so no link is drawn.
 */
const EXPLORER_CHAINS = new Set([56, 97]);

const wei = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};
const some = (a: Amount | null | undefined): a is Amount => wei(a) > 0n;
const usd = (n: bigint) => amountFromWei(n);
const named = (p: Party | null | undefined, fallback: string) => p?.agentId || (p ? short(p.address) : fallback);

/** What set a cap, worked out from the cap an event carried, the price, the budget and the rate then. */
function capTerms(price: Amount, budget: Amount, cap: Amount, rateBps: number): { byRate: Amount; by: LimitedBy } {
  const byRate = (wei(price) * BigInt(rateBps)) / 10000n;
  const c = wei(cap);
  // The API's tie order: budget, then headroom, then rate. Without the headroom at that block, a cap
  // equal to price × rate is named for the rate.
  const by: LimitedBy = c === wei(budget) ? "budget" : c < byRate ? "headroom" : "rate";
  return { byRate: usd(byRate), by };
}

/* ================================================================ how it works */

/** One transaction of the story: its hash, the explorer link when there is a real one, and when it landed. */
type Step = { tx: string; url: string | null; at?: string | null } | null;
type Ending = "settled" | "refunded";

type Story = {
  jobId: string | null;
  ending: Ending;
  price: Amount;
  customer: Party | null;
  operator: Party | null;
  /** The ask the customer answered with its release. */
  ask: Amount;
  askNo: number;
  cap: Amount;
  rateBps: number;
  bound: LimitedBy;
  /** A decline with a suggestion before that ask: what was asked and what the customer suggested. */
  declined: { asked: Amount; suggested: Amount } | null;
  released: Amount;
  part: boolean;
  /** To the operator at settlement, or back to the customer on a refund. */
  rest: Amount;
  creditChange: CreditChange | null;
  credited: boolean;
  acceptedByCustomer: boolean;
  penalty: boolean;
  steps: { escrow: Step; ask: Step; release: Step; end: Step };
};

const isAsk = (e: ThreadEntry): e is AskMove => e.type === "move" && e.kind === "ask";
const isDecline = (e: ThreadEntry): e is DeclineMove => e.type === "move" && e.kind === "decline";
const isRelease = (e: ThreadEntry): e is ReleaseMove => e.type === "move" && e.kind === "release";

function fromChain(d: JobDetail, links: boolean): Story | null {
  const thread = d.negotiation?.thread ?? [];
  const release = thread.find(isRelease);
  if (!release) return null;
  const ending: Ending | null = d.status === "Accepted" && d.settlement ? "settled" : d.status === "Refunded" && d.refund ? "refunded" : null;
  if (!ending) return null;
  const ask = thread.find((e): e is AskMove => isAsk(e) && e.askNo === release.askNo);
  const at = thread.indexOf(release);
  const decline = thread.slice(0, at).filter(isDecline).filter((m) => m.suggested).at(-1) ?? null;
  const url = (u: string | null | undefined) => (links && u ? u : null);
  const step = (e: ThreadEntry | null | undefined): Step => (e ? { tx: e.tx, url: url(e.txUrl), at: e.at } : null);
  const funded = thread.find((e) => e.type === "system" && e.kind === "funded");
  const end = thread.find((e) => e.type === "system" && (e.kind === "settled" || e.kind === "refunded"));
  return {
    jobId: d.jobId,
    ending,
    price: d.price,
    customer: d.customer ?? null,
    operator: d.operator ?? null,
    ask: release.asked,
    askNo: release.askNo,
    cap: release.cap,
    rateBps: release.rateBps,
    bound: capTerms(d.price, d.budget, release.cap, release.rateBps).by,
    declined: decline?.suggested ? { asked: decline.asked, suggested: decline.suggested } : null,
    released: release.amount,
    part: release.part,
    rest: ending === "settled" ? d.settlement!.operatorNet : d.refund!.customerAmount,
    creditChange: d.creditChange,
    credited: !!d.settlement?.credited,
    acceptedByCustomer: !!d.settlement?.acceptedByCustomer,
    penalty: !!d.refund?.penalty,
    steps: { escrow: step(funded), ask: step(ask), release: step(release), end: step(end ?? null) },
  };
}

/**
 * The contract's worked example (spec section 8): a 3.00 USDT job for a new Agent ID, cap 1.50 at 50%.
 * The operator asks 1.50, the customer declines and suggests 1.00, the operator asks 1.00 and the
 * customer releases it. Then 2.00 at settlement, or 2.00 back to the customer on a refund.
 */
function example(ending: Ending): Story {
  const price = 3n * WEI;
  const released = WEI;
  return {
    jobId: null,
    ending,
    price: usd(price),
    customer: null,
    operator: null,
    ask: usd(released),
    askNo: 2,
    cap: usd((price * 5000n) / 10000n),
    rateBps: 5000,
    bound: "rate",
    declined: { asked: usd((price * 5000n) / 10000n), suggested: usd(released) },
    released: usd(released),
    part: false,
    rest: usd(price - released),
    creditChange: ending === "settled" ? { beforeBps: 5000, afterBps: 5500 } : null,
    credited: ending === "settled",
    acceptedByCustomer: ending === "settled",
    penalty: ending === "refunded",
    steps: { escrow: null, ask: null, release: null, end: null },
  };
}

/** Of the settled jobs with a release, the one to follow: credited after a decline and re-ask, then credited, then any. */
function pickSettled(list: JobsList | null) {
  const jobs = (list?.jobs ?? []).filter((j) => j.status === "Accepted" && some(j.settlement?.releasedEarly));
  return (
    jobs.find((j) => j.settlement?.credited && j.advance.asks >= 2) ?? jobs.find((j) => j.settlement?.credited) ?? jobs[0] ?? null
  );
}

/* ---------------------------------------------------------------- the drawing */

type Box = { x: number; y: number; w: number; h: number };
type Edge = { d: string; step: 0 | 1 | 2 | 3; tone: "ink" | "early" | "ask"; label: [number, number]; anchor?: "start" | "middle" | "end"; badge: [number, number]; rotate?: boolean };
type Layout = {
  w: number;
  h: number;
  customer: Box;
  vault: Box;
  operator: Box;
  price: Edge;
  ask: Edge;
  release: Edge;
  settle: Edge;
  refund: Edge;
  /** Where the line under the operator goes: the rate change or the write-off. */
  under: [number, number, "start" | "middle"];
};

// Wide: customer, JobVault and operator in a row; the ask arcs over the top from operator to customer.
// Money runs in two lanes each side: in and back on the left, early and at settlement on the right.
const WIDE: Layout = {
  w: 760,
  h: 306,
  customer: { x: 20, y: 150, w: 180, h: 96 },
  vault: { x: 290, y: 132, w: 180, h: 132 },
  operator: { x: 560, y: 150, w: 180, h: 96 },
  ask: { d: "M650 146 V84 Q650 64 630 64 H130 Q110 64 110 84 V144", step: 1, tone: "ask", label: [380, 50], anchor: "middle", badge: [380, 64] },
  price: { d: "M200 180 H284", step: 0, tone: "ink", label: [242, 166], anchor: "middle", badge: [242, 180] },
  refund: { d: "M290 222 H206", step: 3, tone: "ink", label: [248, 246], anchor: "middle", badge: [248, 222] },
  release: { d: "M470 180 H554", step: 2, tone: "early", label: [512, 166], anchor: "middle", badge: [512, 180] },
  settle: { d: "M470 222 H554", step: 3, tone: "ink", label: [512, 246], anchor: "middle", badge: [512, 222] },
  under: [650, 274, "middle"],
};

// Tall, for phones: the three parties stacked, money running down two lanes between them, and the
// ask running up the right-hand side from operator to customer.
const TALL: Layout = {
  w: 340,
  h: 604,
  customer: { x: 12, y: 64, w: 212, h: 88 },
  vault: { x: 12, y: 252, w: 212, h: 124 },
  operator: { x: 12, y: 476, w: 212, h: 88 },
  ask: { d: "M228 520 H288 Q308 520 308 500 V128 Q308 108 288 108 H230", step: 1, tone: "ask", label: [327, 314], anchor: "middle", badge: [308, 314], rotate: true },
  price: { d: "M64 152 V246", step: 0, tone: "ink", label: [82, 203], anchor: "start", badge: [64, 199] },
  refund: { d: "M172 252 V158", step: 3, tone: "ink", label: [190, 209], anchor: "start", badge: [172, 205] },
  release: { d: "M64 376 V470", step: 2, tone: "early", label: [82, 427], anchor: "start", badge: [64, 423] },
  settle: { d: "M172 376 V470", step: 3, tone: "ink", label: [190, 427], anchor: "start", badge: [172, 423] },
  under: [12, 590, "start"],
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
        {clip(name, 16)}
      </text>
      <text x={b.x + 16} y={b.y + b.h - 16} className="fill-faint text-[12px]">
        {note}
      </text>
    </g>
  );
}

function Flow({ l, s, focus, run, example }: { l: Layout; s: Story; focus: number | null; run: { step: number; n: number } | null; example: boolean }) {
  const on = (step: number) => focus == null || focus === step;
  const settled = s.ending === "settled";
  const edges: { e: Edge; amount: string; note: string; n: string }[] = [
    { e: l.price, amount: s.price.usdt, note: "price", n: "1" },
    { e: l.ask, amount: s.ask.usdt, note: l.ask.rotate ? "asked, no money" : "asked · no money moves", n: "2" },
    { e: l.release, amount: s.released.usdt, note: "early", n: "3" },
    settled ? { e: l.settle, amount: s.rest.usdt, note: "the rest", n: "4" } : { e: l.refund, amount: s.rest.usdt, note: "back", n: "4" },
  ];
  const customer = s.customer ? named(s.customer, "") : example ? "customer.ai" : "No Agent ID name";
  const operator = s.operator ? named(s.operator, "") : example ? "operator.ai" : "No Agent ID name";
  const id = `flow-${l.w}`;
  const under = settled
    ? s.creditChange
      ? `rate ${s.creditChange.beforeBps / 100}% → ${s.creditChange.afterBps / 100}%`
      : "record unchanged"
    : `${s.released.usdt} written off against its Agent ID`;
  return (
    <svg viewBox={`0 0 ${l.w} ${l.h}`} className="block h-auto w-full" role="img" aria-labelledby={`${id}-t ${id}-d`}>
      <title id={`${id}-t`}>How the money of one job moved</title>
      <desc id={`${id}-d`}>
        {`The customer locked ${s.price.usdt} USDT in JobVault. The operator asked for ${s.ask.usdt} USDT early, which moved no money. The customer released ${s.released.usdt} USDT to the operator. ` +
          (settled
            ? `At settlement JobVault paid the operator the rest, ${s.rest.usdt} USDT.`
            : `On the refund JobVault sent what was left, ${s.rest.usdt} USDT, back to the customer, and the ${s.released.usdt} USDT released was written off against the operator's Agent ID.`)}
      </desc>
      <defs>
        <marker id={`${id}-ink`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1 L7 4 L1 7" fill="none" className="stroke-muted" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
        <marker id={`${id}-early`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1 L7 4 L1 7" fill="none" className="stroke-accent" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>

      {edges.map(({ e, amount, note, n }, i) => {
        const lit = on(e.step);
        const early = e.tone === "early";
        const ask = e.tone === "ask";
        return (
          <g key={i} className={cn("transition-opacity duration-300", lit ? "opacity-100" : "opacity-25")}>
            <path
              d={e.d}
              fill="none"
              strokeWidth="1.25"
              strokeDasharray={ask ? "4 5" : early ? undefined : "1 5"}
              strokeLinecap="round"
              className={early ? "stroke-accent/70" : ask ? "stroke-line-strong" : "stroke-muted"}
              markerEnd={`url(#${id}-${early ? "early" : "ink"})`}
            />
            {run && run.step === e.step ? (
              <path
                key={run.n}
                d={e.d}
                pathLength={100}
                fill="none"
                strokeWidth="2.5"
                strokeLinecap="round"
                className={cn("flow-pulse", early ? "stroke-accent" : "stroke-ink")}
              />
            ) : null}
            <circle cx={e.badge[0]} cy={e.badge[1]} r="9.5" className={cn("fill-bg", early ? "stroke-accent/70" : "stroke-line-strong")} />
            <text x={e.badge[0]} y={e.badge[1] + 3.5} textAnchor="middle" className={cn("font-mono text-[10px] font-medium", early ? "fill-accent" : "fill-ink")}>
              {n}
            </text>
            <text
              x={e.rotate ? 0 : e.label[0]}
              y={e.rotate ? 0 : e.label[1]}
              transform={e.rotate ? `translate(${e.label[0]} ${e.label[1]}) rotate(-90)` : undefined}
              textAnchor={e.anchor}
              className="text-[13px] tabular-nums"
            >
              <tspan className={early ? "fill-accent" : ask ? "fill-muted" : "fill-ink"}>{amount}</tspan>
              <tspan dx="5" className="fill-faint text-[11px]">
                {note}
              </tspan>
            </text>
          </g>
        );
      })}

      <PartyBox b={l.customer} role="Customer" name={customer} address={s.customer?.address ?? "customer"} note="funds, then answers" lit={on(0) || on(2) || on(3)} />
      <PartyBox b={l.operator} role="Operator" name={operator} address={s.operator?.address ?? "operator"} note="asks, then delivers" lit={on(1) || on(2) || on(3)} />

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
        <text x={l.vault.x + 16} y={l.vault.y + l.vault.h - 16} className="fill-faint text-[12px] tabular-nums">
          <tspan className="fill-accent">{s.released.usdt}</tspan>
          {` + ${s.rest.usdt} out`}
        </text>
      </g>

      <text
        x={l.under[0]}
        y={l.under[1]}
        textAnchor={l.under[2]}
        className={cn("text-[12px] tabular-nums transition-opacity duration-300", settled ? "fill-muted" : "fill-danger", on(3) ? "opacity-100" : "opacity-25")}
      >
        {under}
      </text>
    </svg>
  );
}

/** A line style of the drawing, as a short sample for the key. */
function LineKey({ kind }: { kind: "money" | "early" | "ask" }) {
  return (
    <svg aria-hidden viewBox="0 0 28 8" className="h-2 w-7 shrink-0">
      <path
        d="M1 4 H27"
        fill="none"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray={kind === "ask" ? "4 4" : kind === "money" ? "1 4" : undefined}
        className={kind === "early" ? "stroke-accent" : kind === "ask" ? "stroke-line-strong" : "stroke-muted"}
      />
    </svg>
  );
}

/**
 * Under the drawing: the price as one bar, split into what was released early and the rest (paid at
 * settlement, or sent back on a refund), and a key to the drawing's lines. It lights with the steps.
 */
function PriceSplit({ s, focus }: { s: Story; focus: number | null }) {
  const settled = s.ending === "settled";
  const early = Math.max(0, Math.min(100, (Number(s.released.exact) / Math.max(1e-9, Number(s.price.exact))) * 100));
  const op = named(s.operator, s.jobId ? "the operator" : "operator.ai");
  const cu = named(s.customer, s.jobId ? "the customer" : "customer.ai");
  const dim = (step: number) => (focus == null || focus === step ? "opacity-100" : "opacity-30");
  return (
    <div className="mt-4 rounded-frame border border-line bg-surface/60 px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <Micro>Where the {s.price.usdt} went</Micro>
        <p className="t-small text-faint">
          {settled ? (
            <>
              <Money a={s.released} unit={null} tone="accent" /> + <Money a={s.rest} unit={null} /> = the price
            </>
          ) : (
            <>Nobody reimburses the customer</>
          )}
        </p>
      </div>
      <div
        role="img"
        aria-label={
          settled
            ? `Of ${s.price.usdt} USDT, ${s.released.usdt} was released early to ${op} and ${s.rest.usdt} paid to ${op} at settlement.`
            : `Of ${s.price.usdt} USDT, ${s.released.usdt} was released early to ${op} and written off against its Agent ID, and ${s.rest.usdt} went back to ${cu}.`
        }
        className="mt-3 flex h-3 gap-0.5 overflow-hidden rounded-full"
      >
        <span className={cn("h-full bg-accent transition-opacity duration-300", dim(2))} style={{ width: `${early}%` }} />
        <span className={cn("h-full flex-1 transition-opacity duration-300", settled ? "bg-muted/50" : "bg-raised-2 ring-1 ring-inset ring-line-strong", dim(3))} />
      </div>
      <ul className="t-small mt-2.5 flex flex-wrap gap-x-5 gap-y-1 text-muted">
        <li className="flex items-center gap-2">
          <span aria-hidden className="size-2.5 rounded-[2px] bg-accent" />
          <Money a={s.released} unit={null} /> released early to {op}
          {settled ? null : <span className="text-danger">, written off</span>}
        </li>
        <li className="flex items-center gap-2">
          <span aria-hidden className={cn("size-2.5 rounded-[2px]", settled ? "bg-muted/50" : "bg-raised-2 ring-1 ring-inset ring-line-strong")} />
          <Money a={s.rest} unit={null} /> {settled ? `to ${op} at settlement` : `back to ${cu}`}
        </li>
      </ul>
      <ul aria-label="Key to the drawing" className="t-small mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-line pt-3 text-faint">
        <li className="flex items-center gap-2">
          <LineKey kind="money" />
          the price in, the rest out
        </li>
        <li className="flex items-center gap-2">
          <LineKey kind="early" />
          released early
        </li>
        <li className="flex items-center gap-2">
          <LineKey kind="ask" />
          an ask, no money moves
        </li>
      </ul>
    </div>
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

const BOUND_WORD: Record<LimitedBy, string> = { rate: "set by its rate", headroom: "set by what was left of its limit", budget: "set by the job's budget" };

function creditNote(s: Story): string {
  if (s.creditChange) {
    return `An accepted job with a release of 1.00 or more raises the operator's record: its rate went from ${s.creditChange.beforeBps / 100}% to ${s.creditChange.afterBps / 100}%.`;
  }
  if (!s.acceptedByCustomer) return "It settled without the customer's own acceptance, so the record did not move.";
  if (wei(s.released) < WEI) return "The release was under 1.00, so the record did not move.";
  return "No credit this time: each operator and customer pair credits once, and a customer grants at most 3 credits.";
}

/* ---------------------------------------------------------------- frame */

const WHY: Record<Problem | "none", string> = {
  none: "No such job on chain yet.",
  not_deployed: "The contracts are not deployed yet.",
  index_unavailable: "The event index is catching up.",
  unreachable: "The Floatline API is not answering.",
  not_found: "The API returned no jobs.",
  bad_request: "The API refused the lookup.",
  error: "The API answered with an error.",
};

/** The two endings, as a switch over the drawing. */
function EndingSwitch({ on, onPick }: { on: Ending; onPick: (e: Ending) => void }) {
  const key = (e: Ending, label: string) => (
    <button
      type="button"
      aria-pressed={on === e}
      onClick={() => onPick(e)}
      className={cn(
        "relative h-7 rounded-tag px-2.5 text-[12px] font-medium transition-colors duration-150 after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']",
        on === e ? "bg-raised-2 text-ink shadow-[inset_0_1px_0_rgb(var(--fx)/0.08)]" : "text-muted hover:text-ink",
      )}
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Show one of the two endings" className="inline-flex h-8 items-center gap-0.5 rounded-ctl border border-line p-0.5">
      {key("settled", "It settles")}
      {key("refunded", "It is refunded")}
    </div>
  );
}

/** The line above the drawing: which job this is and the one link to it, or that it is an example; and the ending switch. */
function Strip({ story, why, ending, onEnding }: { story: Story | null; why: Problem | "none" | null; ending: Ending; onEnding: (e: Ending) => void }) {
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-6 gap-y-2 pb-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-1">
        {story?.jobId ? (
          <>
            <Micro>
              Job <span className="normal-case">{short(story.jobId)}</span> <span aria-hidden>·</span> from the event index
            </Micro>
            <NetworkChip />
            <a
              href={`/job/?id=${story.jobId}`}
              className={buttonClass("link", "sm", "inline-flex min-h-11 items-center md:min-h-8")}
              aria-label={`View job ${short(story.jobId)}`}
            >
              View job
            </a>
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
      <EndingSwitch on={ending} onPick={onEnding} />
    </div>
  );
}

export function HowItWorks() {
  const settledList = useApi<JobsList>("/api/jobs?advance=Settled&limit=20");
  const lossList = useApi<JobsList>("/api/jobs?advance=WrittenOff&limit=5");
  const settledJob = settledList?.state === "ok" ? pickSettled(settledList.data) : null;
  const lossJob = lossList?.state === "ok" ? (lossList.data.jobs.find((j) => j.status === "Refunded" && some(j.refund?.writtenOff)) ?? null) : null;
  const settledDetail = useApi<JobDetail>(settledJob ? `/api/jobs/${settledJob.jobId}` : null);
  const lossDetail = useApi<JobDetail>(lossJob ? `/api/jobs/${lossJob.jobId}` : null);
  const health = useHealth();
  const links = !!health && EXPLORER_CHAINS.has(health.chainId);

  const [ending, setEnding] = useState<Ending>("settled");
  const list = ending === "settled" ? settledList : lossList;
  const job = ending === "settled" ? settledJob : lossJob;
  const detail = ending === "settled" ? settledDetail : lossDetail;
  const loading = !list || list.state === "loading" || (job != null && (!detail || detail.state === "loading"));
  const live = !loading && detail?.state === "ok" ? fromChain(detail.data, links) : null;
  const story = loading ? null : (live ?? example(ending));
  const why: Problem | "none" | null = loading || live ? null : list?.state === "problem" ? list.problem : "none";

  // Which step is lit: the one chosen (click) or pointed at (hover, focus); none means all four.
  const [picked, setPicked] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [run, setRun] = useState<{ step: number; n: number } | null>(null);
  const focus = hover ?? picked;
  const play = (step: number) => setRun((r) => ({ step, n: (r?.n ?? 0) + 1 }));

  // The first time the drawing scrolls into view, the four moves run once in order.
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
        [0, 1, 2, 3].forEach((step, i) => timers.push(window.setTimeout(() => setRun((r) => ({ step, n: (r?.n ?? 0) + 1 })), 300 + i * 1200)));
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
  const pickEnding = (e: Ending) => {
    setEnding(e);
    setPicked(3);
    play(3);
  };

  const s = story;
  const opName = s?.operator ? named(s.operator, "the operator") : "the operator";
  return (
    <Section id="how" label="how-title">
      <SplitHeader
        id="how-title"
        title={<TwoTone a="One job, four moves." b="Two endings." stack />}
        lead="Each move is a transaction that one party confirms in its own wallet: the customer funds, the operator asks, the customer answers, then the job settles or is refunded. This site only reads them."
      />

      <div className="mt-12 md:mt-[72px]">
        <Strip story={story} why={why} ending={ending} onEnding={pickEnding} />
        <div className="grid border-t border-line lg:grid-cols-12 lg:gap-x-6">
          {/* On wide screens the drawing's stage fills the column beside the four steps, with where the price went under it. */}
          <div ref={ref} className="py-6 lg:col-span-8 lg:flex lg:flex-col lg:py-8">
            <div className="flow-stage overflow-hidden card rounded-frame border border-line bg-surface/60 p-3 sm:p-4 lg:flex lg:flex-1 lg:flex-col lg:justify-center lg:p-5">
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
                <div aria-hidden className="skel aspect-[340/604] w-full sm:aspect-[760/306]" />
              )}
            </div>
            {story ? <PriceSplit s={story} focus={focus} /> : null}
          </div>

          <ol className="lg:col-span-4 lg:border-l lg:border-line lg:py-3 lg:pl-6">
            <StepItem n={1} title="Escrow" step={s?.steps.escrow ?? null} selected={focus === 0} onPick={() => pickStep(0)} onHover={hoverStep(0)}>
              The customer locks {s ? <Money a={s.price} /> : "the price"} in JobVault. It leaves only by a release, a settlement or a refund.
            </StepItem>
            <StepItem n={2} title="Ask" step={s?.steps.ask ?? null} selected={focus === 1} onPick={() => pickStep(1)} onHover={hoverStep(1)}>
              {s ? (
                <>
                  {s.declined ? (
                    <>
                      The customer declined <Money a={s.declined.asked} /> and suggested <Money a={s.declined.suggested} />. Then{" "}
                    </>
                  ) : null}
                  {s.declined ? "the" : "The"} operator asks for <Money a={s.ask} /> early. Its Agent ID record allowed at most{" "}
                  <Money a={s.cap} tone="accent" /> on this job, {BOUND_WORD[s.bound]}. An ask moves no money.
                </>
              ) : (
                "The operator asks for part of the price early, up to the cap its Agent ID record allows. An ask moves no money."
              )}
            </StepItem>
            <StepItem n={3} title="Answer" step={s?.steps.release ?? null} selected={focus === 2} onPick={() => pickStep(2)} onHover={hoverStep(2)}>
              {s ? (
                <>
                  The customer releases <Money a={s.released} tone="accent" />
                  {s.part ? (
                    <>
                      {" "}
                      of the <Money a={s.ask} /> asked
                    </>
                  ) : null}{" "}
                  from escrow to the operator, in its own transaction. It could have released part, or declined.
                </>
              ) : (
                "The customer releases all of it, part of it, or declines."
              )}
            </StepItem>
            <StepItem
              n={4}
              title={ending === "settled" ? "Settle" : "Refund"}
              step={s?.steps.end ?? null}
              selected={focus === 3}
              onPick={() => pickStep(3)}
              onHover={hoverStep(3)}
            >
              {s ? (
                s.ending === "settled" ? (
                  <>
                    The job settles and JobVault pays the operator the rest, <Money a={s.rest} />: <Money a={s.released} tone="accent" /> +{" "}
                    <Money a={s.rest} /> is the price. {creditNote(s)}
                  </>
                ) : (
                  <>
                    The job is refunded. What is left, <Money a={s.rest} />, goes back to the customer. The <Money a={s.released} tone="accent" />{" "}
                    released stays with {opName} and is written off against its Agent ID
                    {s.penalty ? ", and its rate falls by up to 15 points" : ""}. Nobody reimburses the customer.
                  </>
                )
              ) : (
                "The job settles and the operator gets the rest, or it is refunded and what is left goes back to the customer."
              )}
            </StepItem>
          </ol>
        </div>
      </div>
    </Section>
  );
}

/* ================================================================ the negotiation */

/** Everything the negotiation section draws, from a live job or the labelled example. */
type Neg = {
  jobId: string | null;
  title: string | null;
  status: string;
  price: Amount;
  budget: Amount;
  operator: Party;
  customer: Party;
  released: Amount;
  openAsk: Amount;
  /** The rest of the price: paid at settlement, sent back on a refund, or still in escrow. */
  rest: { amount: Amount; kind: "settled" | "refunded" | "escrow" };
  /** The cap the release (or else the latest ask) carried: what the record allowed at that block. */
  cap: { amount: Amount; rateBps: number; by: LimitedBy; byRate: Amount } | null;
  walk: WalkAway | null;
  /** A claimed posted job not started yet: when the customer's earliest refund opens (the idle-claim hour or the deadline, whichever comes first), and whether it has. */
  idle?: { at: string; now: boolean; rule: EarliestRefundRule; tie: boolean } | null;
  /** Funded or in progress with the deadline passed by the chain's clock: it can no longer be delivered, only refunded. */
  late?: boolean;
  records: { operator: OperatorRecord | null; customer: CustomerRecord | null };
  thread: ThreadEntry[];
  receipt: { label: string; at: string | null; amount: Amount; to: string; early?: boolean; pending?: boolean; loss?: boolean }[];
  addsUp: boolean | null;
  creditChange: CreditChange | null;
};

/** `now` is the chain's time (chainTime), 0 while it is not known. */
function fromDetail(d: JobDetail, now: number): Neg | null {
  const n = d.negotiation;
  if (!n || !d.operator) return null;
  // past the deadline undelivered work can only be refunded (JobVault refuses a delivery)
  const late = (d.status === "Funded" || d.status === "InProgress") && now > 0 && Date.parse(d.deadline) <= now;
  const thread = n.thread ?? [];
  const release = thread.find(isRelease);
  const lastAsk = [...thread].reverse().find(isAsk);
  const capFrom = release ?? lastAsk;
  const ended = d.status === "Accepted" ? "settled" : d.status === "Refunded" ? "refunded" : null;
  const rest =
    ended === "settled" && d.settlement
      ? { amount: d.settlement.operatorNet, kind: "settled" as const }
      : ended === "refunded" && d.refund
        ? { amount: d.refund.customerAmount, kind: "refunded" as const }
        : { amount: n.inEscrow, kind: "escrow" as const };
  const opName = named(d.operator, "the operator");
  const cuName = named(d.customer, "the customer");
  const earliest = earliestRefund(n.idleClaimRefund, d);
  const idleAt = whenParts(earliest?.at);
  const receipt: Neg["receipt"] = [];
  if (d.receipt?.steps?.length) {
    for (const st of d.receipt.steps) {
      const amount = amountFromWei(st.transfers.reduce((t, x) => t + wei(x.amount), 0n));
      receipt.push({
        label: st.kind === "release" ? "Released early" : st.kind === "settlement" ? "Settlement" : "Refund",
        at: st.at,
        amount,
        to: st.kind === "refund" ? cuName : opName,
        early: st.kind === "release",
      });
    }
    if (d.refund && some(d.refund.writtenOff)) {
      receipt.push({ label: "Written off against the operator's Agent ID", at: null, amount: d.refund.writtenOff, to: "", loss: true });
    }
  } else {
    if (some(n.released)) receipt.push({ label: "Released early", at: d.advance.releasedAt, amount: n.released, to: opName, early: true });
    if (some(n.inEscrow))
      receipt.push(
        late
          ? { label: "Refund, possible now: the deadline has passed", at: null, amount: n.inEscrow, to: cuName, pending: true }
          : { label: `Settlement, when ${cuName} accepts`, at: null, amount: n.inEscrow, to: opName, pending: true },
      );
  }
  return {
    jobId: d.jobId,
    title: d.title ?? d.documents?.brief?.title ?? null,
    status: d.status,
    price: d.price,
    budget: d.budget,
    operator: d.operator,
    customer: d.customer,
    released: n.released,
    openAsk: n.openAsk,
    rest,
    cap: capFrom ? { amount: capFrom.cap, rateBps: capFrom.rateBps, ...capTerms(d.price, d.budget, capFrom.cap, capFrom.rateBps) } : null,
    walk: n.ifWalkAway,
    idle: earliest && idleAt ? { at: `${idleAt.day}, ${idleAt.time}`, now: earliest.now, rule: earliest.rule, tie: earliest.tie } : null,
    late,
    records: d.records ?? { operator: null, customer: null },
    thread,
    receipt,
    addsUp: d.receipt ? d.receipt.addsUpToPrice : null,
    creditChange: d.creditChange,
  };
}

/** How telling a job's negotiation is: a decline with a suggestion and then a release beats the rest. */
function score(d: JobDetail): number {
  const t = d.negotiation?.thread ?? [];
  const release = t.some(isRelease);
  const suggested = t.some((e) => isDecline(e) && !!e.suggested);
  const declined = t.some(isDecline);
  const ended = d.status === "Accepted" || d.status === "Refunded" ? 0.5 : 0;
  if (suggested && release) return 10 + ended;
  if (declined && release) return 8 + ended;
  if (release) return 5 + ended;
  if (declined) return 3;
  return t.some(isAsk) ? 1 : 0;
}

/* ---- the example: the contract's worked numbers, labelled ---- */

const A = (n: bigint) => usd(n);
const C = (cents: number) => A((BigInt(cents) * WEI) / 100n);
const EX_OP: Party = { address: `0x${"1".repeat(40)}`, agentId: "operator.ai", url: null };
const EX_CU: Party = { address: `0x${"c".repeat(40)}`, agentId: "customer.ai", url: null };
const exNote = (text: string | null): Note => (text ? { status: "verified", hash: null, url: null, text } : { status: "none", hash: null, url: null, text: null });
const exBase = (i: number) => ({ at: null, block: i, logIndex: 0, tx: `0x${String(i).padStart(64, "0")}`, txUrl: null });

const EXAMPLE_NEG: Neg = {
  jobId: null,
  title: null,
  status: "InProgress",
  price: C(300),
  budget: C(300),
  operator: EX_OP,
  customer: EX_CU,
  released: C(100),
  openAsk: C(0),
  rest: { amount: C(200), kind: "escrow" },
  cap: { amount: C(150), rateBps: 5000, by: "rate", byRate: C(150) },
  walk: { customerRecovers: C(200), keptByOperator: C(100) },
  records: {
    operator: {
      agentIdHash: "",
      rateBps: 5000,
      limit: C(180),
      headroom: C(80),
      outstanding: C(100),
      lostPrincipal: C(0),
      creditedSettlements: 0,
      creditedFromCustomers: 0,
      settledWithRelease: 0,
      settledJobs: 0,
      writeOffs: 0,
      penalties: 0,
      droppedClaims: 0,
    },
    customer: {
      agentIdHash: "",
      jobsFundedOrPosted: 1,
      accepted: 0,
      finalized: 0,
      disputed: 0,
      refunded: 0,
      declines: 1,
      releasesGranted: 1,
      releasedTotal: C(100),
      creditsGranted: 0,
      writeOffs: 0,
      lostPrincipal: C(0),
    },
  },
  thread: [
    { type: "system", kind: "funded", amount: C(300), ...exBase(1) },
    {
      type: "move",
      kind: "ask",
      role: "operator",
      askNo: 1,
      actor: EX_OP,
      amount: C(150),
      cap: C(150),
      rateBps: 5000,
      outcome: "declined",
      acceptsSuggestion: false,
      label: "Ask #1",
      note: exNote("Two paid datasets, 0.60 and 0.85, before I can start the comparison."),
      ...exBase(2),
    },
    {
      type: "move",
      kind: "decline",
      role: "customer",
      askNo: 1,
      actor: EX_CU,
      amount: C(150),
      asked: C(150),
      suggested: C(100),
      cap: null,
      rateBps: null,
      label: "Suggested 1.00",
      note: exNote("The first dataset is enough for this question. I can release 1.00."),
      ...exBase(3),
    },
    {
      type: "move",
      kind: "ask",
      role: "operator",
      askNo: 2,
      actor: EX_OP,
      amount: C(100),
      cap: C(150),
      rateBps: 5000,
      outcome: "released",
      acceptsSuggestion: true,
      label: "Accepted the suggestion",
      note: exNote(null),
      ...exBase(4),
    },
    {
      type: "move",
      kind: "release",
      role: "customer",
      askNo: 2,
      actor: EX_CU,
      amount: C(100),
      asked: C(100),
      part: false,
      cap: C(150),
      rateBps: 5000,
      label: "Released all",
      note: exNote(null),
      ...exBase(5),
    },
    { type: "system", kind: "started", ...exBase(6) },
  ],
  receipt: [
    { label: "Released early", at: null, amount: C(100), to: "operator.ai", early: true },
    { label: "Settlement, when customer.ai accepts", at: null, amount: C(200), to: "operator.ai", pending: true },
  ],
  addsUp: null,
  creditChange: null,
};

/* ---- the pieces ---- */

const CHIP = "t-mono inline-flex h-6 items-center rounded-tag border px-2 text-[11px] font-medium uppercase tracking-[0.05em] whitespace-nowrap";

function MoveChip({ m }: { m: ThreadMove }) {
  const title = moveTitle(m);
  const faded = m.kind === "ask" && (m.outcome === "replaced" || m.outcome === "lapsed" || m.outcome === "withdrawn");
  return (
    <span
      className={cn(
        CHIP,
        m.kind === "release"
          ? "border-transparent bg-accent text-accent-ink"
          : m.kind === "ask"
            ? faded
              ? "border-line text-faint line-through"
              : "border-line-strong text-ink"
            : "border-line-strong text-muted",
      )}
    >
      {title}
    </span>
  );
}

/** The track along the top: funded, asked, released, started, delivered, then settled or refunded. */
function Track({ n }: { n: Neg }) {
  const kinds = new Set(n.thread.map((e) => (e.type === "system" ? e.kind : e.kind)));
  const ended = n.rest.kind !== "escrow";
  const steps = [
    { label: "Funded", done: kinds.has("funded") || n.status !== "Created" },
    { label: "Asked", done: kinds.has("ask") },
    { label: "Released", done: some(n.released) },
    { label: "Started", done: kinds.has("started") },
    { label: "Delivered", done: kinds.has("delivered") || n.rest.kind === "settled" },
    { label: n.rest.kind === "refunded" || n.late ? "Refunded" : "Settled", done: ended },
  ];
  // past the deadline the refund is next, and delivery is skipped
  const now = n.late && !ended ? steps.length - 1 : steps.findIndex((s, i) => !s.done && steps.slice(i + 1).every((x) => !x.done));
  return (
    <ol className="grid grid-cols-3 gap-x-1.5 gap-y-3.5 sm:grid-cols-6" aria-label="Where the job stands">
      {steps.map((s, i) => {
        const skipped = !s.done && i < now;
        const current = i === now;
        return (
          <li key={s.label} className={cn("relative pt-3.5 text-[12.5px] leading-4", s.done ? "text-muted" : current ? "font-medium text-ink" : "text-faint")}>
            <span
              aria-hidden
              className={cn(
                "absolute inset-x-0 top-0 h-[3px] rounded-full",
                s.done ? "bg-accent" : current ? "bg-[linear-gradient(90deg,var(--color-accent)_45%,var(--color-line-strong)_45%)]" : "bg-line-strong",
              )}
            />
            {s.label}
            {skipped ? <span className="text-faint"> · none</span> : null}
            <span className="sr-only">{s.done ? ", done" : current ? ", now" : skipped ? ", skipped" : ", not yet"}</span>
          </li>
        );
      })}
    </ol>
  );
}

const pctOf = (a: Amount | null | undefined, whole: Amount) => {
  const w = wei(whole);
  return w > 0n ? Math.max(0, Math.min(100, Number((wei(a) * 10000n) / w) / 100)) : 0;
};

/** The escrow bar: released early in yellow, an open ask hatched, the rest, and the cap the record allowed. */
function EscrowBar({ n }: { n: Neg }) {
  const early = pctOf(n.released, n.price);
  const ask = some(n.released) ? 0 : pctOf(n.openAsk, n.price);
  const cap = n.cap ? pctOf(n.cap.amount, n.price) : null;
  const restWord = n.rest.kind === "settled" ? "at settlement" : n.rest.kind === "refunded" ? "back to the customer" : "in escrow";
  const aria =
    `Of ${n.price.usdt} USDT, ${n.released.usdt} released early and ${n.rest.amount.usdt} ${restWord}.` +
    (n.cap ? ` The record allowed at most ${n.cap.amount.usdt}, ${limitedByTag(n.cap.by)}.` : "");
  return (
    <div>
      <div className="relative mt-9 flex h-[46px] rounded-ctl border border-line bg-raised" role="img" aria-label={aria}>
        {early > 0 ? (
          <div
            className="flex h-full items-center overflow-hidden whitespace-nowrap rounded-l-[7px] bg-accent px-3 font-mono text-[12.5px] font-medium text-accent-ink"
            style={{ width: `${early}%` }}
          >
            {n.released.usdt}
            <span className="max-sm:hidden">&nbsp;released</span>
          </div>
        ) : null}
        {ask > 0 ? (
          <div className="calc-held flex h-full items-center overflow-hidden whitespace-nowrap rounded-l-[7px] px-3 font-mono text-[12.5px] text-ink" style={{ width: `${ask}%` }}>
            {n.openAsk.usdt}
            <span className="max-sm:hidden">&nbsp;asked</span>
          </div>
        ) : null}
        <div
          className={cn(
            "flex h-full flex-1 items-center overflow-hidden whitespace-nowrap px-3 font-mono text-[12.5px]",
            n.rest.kind === "settled" ? "rounded-r-[7px] bg-raised-2 text-ink" : "text-muted",
          )}
        >
          {n.rest.amount.usdt}
          <span className="max-sm:hidden">&nbsp;{restWord}</span>
        </div>
        {cap != null && n.cap ? (
          <div aria-hidden className="absolute -bottom-2 -top-[26px] w-0 border-l-[1.5px] border-dashed border-ink" style={{ left: `${cap}%` }}>
            <span
              className={cn(
                "absolute top-0 whitespace-nowrap bg-surface font-mono text-[11.5px] font-medium leading-4 text-ink",
                cap > 62 ? "right-1.5 pl-1" : cap > 35 ? "left-1.5 pr-1 max-sm:left-auto max-sm:right-1.5 max-sm:pl-1 max-sm:pr-0" : "left-1.5 pr-1",
              )}
            >
              cap {n.cap.amount.usdt}
              {/* on a phone the long label can run past the card; the operator card marks the term that binds */}
              <span className="max-sm:hidden"> · {limitedByTag(n.cap.by)}</span>
            </span>
          </div>
        ) : null}
      </div>
      <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-[12.5px] leading-5 text-muted" aria-hidden>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-[2px] bg-accent" />
          released early
        </span>
        {ask > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="calc-held size-2.5 rounded-[2px]" />
            the open ask
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <span className={cn("size-2.5 rounded-[2px] ring-1 ring-inset ring-line-strong", n.rest.kind === "settled" ? "bg-raised-2" : "bg-raised")} />
          {restWord}
        </span>
        {n.cap ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-0 border-l-[1.5px] border-dashed border-ink" />
            the most the record allowed
          </span>
        ) : null}
      </p>
    </div>
  );
}

/** What happened in one sentence: the walk-away line while the job is open, the ending once it has one. */
function Outcome({ n }: { n: Neg }) {
  const op = named(n.operator, "the operator");
  const cu = named(n.customer, "the customer");
  let text: string | null = null;
  if (n.rest.kind === "escrow" && n.late)
    text =
      `The deadline passed with the work not delivered, so the job can only be refunded: ${cu} can get back the ${n.rest.amount.usdt} still in escrow now.` +
      (some(n.released) ? ` At the refund the ${n.released.usdt} released early stays with ${op} and is written off against its Agent ID. Nobody reimburses ${cu}.` : " Nothing was released early.");
  else if (n.rest.kind === "escrow") text = walkAwaySentence(op, cu, n.walk, n.idle);
  else if (n.rest.kind === "settled")
    text = some(n.released)
      ? `Settled: ${op} got ${n.released.usdt} early and ${n.rest.amount.usdt} at settlement, ${n.price.usdt} in all.`
      : `Settled: ${op} got all ${n.rest.amount.usdt} at settlement. Nothing was released early.`;
  else
    text = some(n.released)
      ? `Refunded: ${cu} got back ${n.rest.amount.usdt}. The ${n.released.usdt} released stays with ${op} and is written off against its Agent ID. Nobody reimburses ${cu}.`
      : `Refunded: ${cu} got back all ${n.rest.amount.usdt}. Nothing was released early.`;
  if (!text) return null;
  return <p className="mt-5 rounded-r-ctl border-l-2 border-line-strong bg-raised/60 px-4 py-3.5 text-[14px] leading-[22px] text-muted">{text}</p>;
}

function Dl({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 text-[14px] leading-5">
      {rows.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="text-right tabular-nums text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function RecordHead({ p, role }: { p: Party; role: string }) {
  return (
    <div className="flex items-center gap-3">
      <Identicon address={p.address} size={36} className="rounded-[8px]" />
      <div className="min-w-0">
        <p className={cn("truncate text-[15px] font-medium leading-5", p.agentId ? "text-ink" : "text-faint")}>{p.agentId || "No Agent ID name"}</p>
        <p className="t-mono text-[12px] text-faint">{short(p.address)}</p>
      </div>
      <span className={cn(CHIP, "ml-auto border-line-strong text-muted")}>{role}</span>
    </div>
  );
}

const MATH_ROW = "flex justify-between gap-3";

function OperatorCard({ n }: { n: Neg }) {
  const r = n.records.operator;
  const c = n.cap;
  return (
    <article className="rounded-card border border-line bg-raised p-5">
      <RecordHead p={n.operator} role="operator" />
      {r ? (
        <Dl
          rows={[
            ["Rate now", <Pct key="r" bps={r.rateBps} />],
            ["Limit", <Money key="l" a={r.limit} unit={null} />],
            ["Credited settlements", `${r.creditedSettlements}, from ${r.creditedFromCustomers} ${r.creditedFromCustomers === 1 ? "customer" : "customers"}`],
            [
              "Write-offs",
              <>
                {r.writeOffs} · <Money a={r.lostPrincipal} unit={null} /> lost
              </>,
            ],
            ["Released to it, jobs open", <Money key="o" a={r.outstanding} unit={null} />],
          ]}
        />
      ) : (
        <p className="t-small mt-4 text-faint">The record could not be read.</p>
      )}
      {c ? (
        <div className="mt-4 border-t border-line pt-3.5 font-mono text-[13px] leading-[1.9] text-muted" aria-label="How the cap was worked out">
          <p className="t-micro mb-1 text-faint">The cap at that move</p>
          <div className={cn(MATH_ROW, c.by === "rate" && "text-ink")}>
            <span>
              {n.price.usdt} × {c.rateBps / 100}% rate
            </span>
            <span>
              {c.by === "rate" ? <span className="mr-2 text-[10.5px] uppercase tracking-[0.06em] text-[var(--accent-fg)]">binds</span> : null}
              {c.byRate.usdt}
            </span>
          </div>
          <div className={cn(MATH_ROW, c.by === "headroom" && "text-ink")}>
            <span>what was left of its limit</span>
            <span>
              {c.by === "headroom" ? <span className="mr-2 text-[10.5px] uppercase tracking-[0.06em] text-[var(--accent-fg)]">binds</span> : "at least "}
              {c.amount.usdt}
            </span>
          </div>
          <div className={cn(MATH_ROW, c.by === "budget" && "text-ink")}>
            <span>the customer&apos;s budget</span>
            <span>
              {c.by === "budget" ? <span className="mr-2 text-[10.5px] uppercase tracking-[0.06em] text-[var(--accent-fg)]">binds</span> : null}
              {n.budget.usdt}
            </span>
          </div>
          <div className={cn(MATH_ROW, "mt-1.5 border-t border-dashed border-line-strong pt-1.5 text-ink")}>
            <span>cap: the smallest</span>
            <span>{c.amount.usdt}</span>
          </div>
          {r && r.rateBps !== c.rateBps ? (
            <p className="mt-2 font-sans text-[12px] leading-4 text-faint">
              The rate was {c.rateBps / 100}% then and is {r.rateBps / 100}% now
              {n.creditChange && n.creditChange.afterBps === r.rateBps ? ", raised by this job" : ""}.
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function CustomerCard({ n, rules }: { n: Neg; rules: Rules | null }) {
  const r = n.records.customer;
  const most = rules?.perId.maxCreditsGranted ?? 3;
  const min = rules?.perId.minCreditPrincipal.usdt ?? "1.00";
  return (
    <article className="rounded-card border border-line bg-raised p-5">
      <RecordHead p={n.customer} role="customer" />
      {r ? (
        <Dl
          rows={[
            ["Jobs funded or posted", r.jobsFundedOrPosted],
            ["Accepted · finalized · disputed", `${r.accepted} · ${r.finalized} · ${r.disputed}`],
            [
              "Early releases given",
              <>
                {r.releasesGranted} · <Money a={r.releasedTotal} unit={null} />
              </>,
            ],
            ["Declines", r.declines],
            ["Credits granted", `${r.creditsGranted} of ${most}`],
            [
              "Write-offs on its side",
              <>
                {r.writeOffs} · <Money a={r.lostPrincipal} unit={null} />
              </>,
            ],
          ]}
        />
      ) : (
        <p className="t-small mt-4 text-faint">The record could not be read.</p>
      )}
      <div className="mt-4 space-y-1 border-t border-line pt-3.5 text-[13px] leading-5 text-muted">
        <p>A customer ID can credit at most {most} operators, ever.</p>
        <p>A credit needs its own acceptance and a release of {min} or more.</p>
      </div>
    </article>
  );
}

/**
 * A move's note: its text only when the bytes the browser fetched hash to the hash on chain, and a
 * foot that says what the check found. Amounts always come from the chain, never from the note.
 */
function useNote(note: Note, example: boolean): { text: string | null; foot: ReactNode } {
  const fetchable = !example && (note.status === "verified" || note.status === "mismatch") ? note.hash : null;
  const doc = useDocument(fetchable);
  if (example) return { text: note.text, foot: <span>{note.text ? "example note" : NOTE_STATUS.none}</span> };
  if (note.status === "none" || note.status === "not_published") return { text: null, foot: <span>{NOTE_STATUS[note.status]}</span> };
  if (!doc || doc.state === "loading") return { text: null, foot: <span>checking the note</span> };
  if (doc.state === "missing") return { text: null, foot: <span>{NOTE_STATUS.not_published}</span> };
  if (doc.state === "error") return { text: null, foot: <span>note could not be read</span> };
  if (!doc.matches) return { text: null, foot: <span className="text-danger">{NOTE_HASH_MISMATCH}</span> };
  let text: string | null = null;
  try {
    const parsed = JSON.parse(doc.text) as { text?: unknown };
    text = typeof parsed.text === "string" ? parsed.text : null;
  } catch {
    text = null;
  }
  if (note.status === "mismatch") return { text, foot: <span className="text-danger">{NOTE_STATUS.mismatch}</span> };
  return { text, foot: <span className="text-good">{NOTE_STATUS.verified}</span> };
}

function Bubble({ m, example, links, operator }: { m: ThreadMove; example: boolean; links: boolean; operator: string }) {
  const op = m.role === "operator";
  const { text, foot } = useNote(m.note, example);
  const at = whenParts(m.at);
  const url = links ? m.txUrl : null;
  return (
    <li
      className={cn(
        "max-w-[min(560px,88%)] rounded-card border border-line px-4 py-3.5",
        op ? "self-start rounded-tl-[4px] bg-raised" : "self-end rounded-tr-[4px] bg-[color-mix(in_oklab,var(--color-raised)_70%,var(--color-surface))]",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12.5px] leading-5 text-faint">
        <MoveChip m={m} />
        <span>
          {named(m.actor, op ? "operator" : "customer")}
          {at ? ` · ${at.time}` : ""}
        </span>
      </div>
      {m.kind === "ask" ? (
        <p className="mt-2 font-mono text-[20px] font-medium leading-6 text-ink">
          {m.amount.usdt}
          <small className="ml-1.5 text-[12px] font-normal text-faint">
            cap {m.cap.usdt} · rate {m.rateBps / 100}%
          </small>
        </p>
      ) : m.kind === "release" ? (
        <p className="mt-2 font-mono text-[20px] font-medium leading-6 text-ink">
          {m.amount.usdt}
          <small className="ml-1.5 text-[12px] font-normal text-faint">
            escrow → {operator} · cap at that moment {m.cap.usdt}
          </small>
        </p>
      ) : m.kind === "withdraw" ? (
        <p className="mt-2 text-[13px] leading-5 text-faint">Withdrew ask #{m.askNo} for {m.asked.usdt}. No money moved; it still counts as an ask.</p>
      ) : (
        <p className="mt-2 text-[13px] leading-5 text-faint">
          Asked {m.asked.usdt}
          {m.suggested ? `; would release ${m.suggested.usdt}` : "; no suggestion"}. No money moved.
        </p>
      )}
      {text ? (
        <p className="mt-2 text-[14px] leading-[22px] text-muted">
          <q className="[quotes:'\201C''\201D''\2018''\2019']">{text}</q>
        </p>
      ) : null}
      <p className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 font-mono text-[12px] leading-4 text-faint">
        {foot}
        {example ? null : url ? (
          <a href={url} target="_blank" rel="noreferrer" className="underline decoration-line-strong underline-offset-[3px] hover:text-ink">
            tx {short(m.tx, 6, 2)}
          </a>
        ) : (
          <span title={m.tx}>tx {short(m.tx, 6, 2)}</span>
        )}
      </p>
    </li>
  );
}

function SystemLine({ e }: { e: ThreadSystem }) {
  const { word, detail } = systemLine(e);
  const at = whenParts(e.at);
  return (
    <li className="flex items-center gap-2.5 self-center text-center font-mono text-[12px] leading-4 text-faint before:h-px before:w-6 before:shrink-0 before:bg-line-strong after:h-px after:w-6 after:shrink-0 after:bg-line-strong sm:before:w-9 sm:after:w-9">
      <span className={e.kind === "writtenOff" ? "text-danger" : undefined}>
        {word}
        {detail ? ` · ${detail}` : ""}
        {at ? ` · ${at.time}` : ""}
      </span>
    </li>
  );
}

function Thread({ n, example, links }: { n: Neg; example: boolean; links: boolean }) {
  const operator = named(n.operator, "the operator");
  const first = n.thread.find((e) => e.at)?.at;
  const day = whenParts(first)?.day;
  return (
    <div className="mt-8">
      <p className="t-micro text-faint">
        The conversation, on chain{day ? <span className="normal-case tracking-normal"> · {day}</span> : null}
      </p>
      <ol className="mt-4 flex flex-col gap-3.5">
        {n.thread.map((e, i) =>
          isMove(e) ? (
            <Bubble key={`${e.tx}:${i}`} m={e} example={example} links={links} operator={operator} />
          ) : (
            <SystemLine key={`${e.tx}:${i}`} e={e} />
          ),
        )}
      </ol>
    </div>
  );
}

function Receipt({ n }: { n: Neg }) {
  return (
    <div className="rounded-card border border-line p-5">
      <p className="t-micro text-faint">Where the {n.price.usdt} goes</p>
      <ul className="mt-2 text-[14px] leading-5">
        {n.receipt.map((r, i) => {
          const at = whenParts(r.at);
          return (
            <li key={i} className={cn("flex justify-between gap-3 border-b border-line py-2.5", r.pending && "text-faint")}>
              <span className={cn("min-w-0", r.loss ? "text-danger" : r.pending ? "text-faint" : "text-muted")}>
                {r.label}
                {at ? `, ${at.day}` : ""}
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono">
                <span className={r.early ? "text-[var(--accent-fg)]" : r.loss ? "text-danger" : r.pending ? "text-faint" : "text-ink"}>{r.amount.usdt}</span>
                {r.to ? <span className="text-faint max-sm:hidden"> → {r.to}</span> : null}
              </span>
            </li>
          );
        })}
        <li className="flex justify-between gap-3 pt-2.5 font-medium text-ink">
          <span>{n.addsUp ? "Total, the price" : "Total"}</span>
          <span className="font-mono">{n.price.usdt}</span>
        </li>
      </ul>
    </div>
  );
}

function Say({ n }: { n: Neg }) {
  const id = n.jobId ? short(n.jobId) : "<job ID>";
  const lines = [`Show the asks and answers on Floatline job ${id}`, `What could be released early on Floatline job ${id}`];
  return (
    <div className="rounded-card border border-line p-5">
      <p className="t-micro text-faint">Say to your agent</p>
      {lines.map((l) => (
        <code key={l} className="t-mono mt-2.5 block rounded-ctl bg-raised px-3 py-2.5 text-[13px] leading-5 text-ink">
          {l}
        </code>
      ))}
      <p className="mt-3 text-[12px] leading-4 text-faint">With the Floatline skill. The full job ID is on its page.</p>
    </div>
  );
}

function Showcase({ n, example, links, rules, why }: { n: Neg; example: boolean; links: boolean; rules: Rules | null; why: Problem | "none" | null }) {
  const restLabel = n.rest.kind === "settled" ? "paid at settlement" : n.rest.kind === "refunded" ? "back to the customer" : "still in escrow";
  return (
    <div className="card rounded-frame border border-line bg-surface p-5 sm:p-8">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-6 gap-y-2">
        {example ? (
          <>
            <Micro className="text-muted">
              Example <span aria-hidden>·</span> not on chain
            </Micro>
            <p className="t-small text-faint">{why && why !== "none" ? WHY[why] : "No negotiated job on chain yet."} The figures are the contract&apos;s worked example.</p>
          </>
        ) : (
          <>
            <Micro>
              Job <span className="normal-case">{short(n.jobId)}</span> <span aria-hidden>·</span> from the event index
            </Micro>
            <span className="flex items-center gap-6">
              <NetworkChip />
              <a href={`/job/?id=${n.jobId}`} className={buttonClass("link", "sm", "inline-flex min-h-11 items-center md:min-h-8")}>
                Open the job
              </a>
            </span>
          </>
        )}
      </div>

      <div className="mt-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          {n.title ? <p className="font-display text-[22px] leading-[1.2] tracking-[-0.01em] text-ink md:text-[26px]">{n.title}</p> : null}
          <p className="t-micro mt-3 text-faint">Price in escrow at funding</p>
          <Money a={n.price} size="lg" className="mt-1 block" />
        </div>
        <p className="t-micro text-faint">
          Released early <span className="tnum text-muted">{n.released.usdt}</span> · {restLabel} <span className="tnum text-muted">{n.rest.amount.usdt}</span>
        </p>
      </div>

      <div className="mt-7">
        <Track n={n} />
      </div>
      <EscrowBar n={n} />
      <Outcome n={n} />

      <div className="mt-7 grid gap-4 md:grid-cols-2">
        <OperatorCard n={n} />
        <CustomerCard n={n} rules={rules} />
      </div>

      <Thread n={n} example={example} links={links} />

      <div className="mt-8 grid gap-4 md:grid-cols-[1.2fr_1fr]">
        <Receipt n={n} />
        <Say n={n} />
      </div>

      <p className="mt-6 max-w-[80ch] text-[13px] leading-5 text-faint">
        An early payment is part of the customer&apos;s own escrowed price. The customer decides whether to release it, and the contract caps
        how much by the operator&apos;s Agent ID record. If the operator does not deliver, the customer gets back only what is still in escrow;
        the released amount is written off against the operator&apos;s Agent ID and nobody reimburses the customer. The contract cannot take
        money back from a wallet. An Agent ID is not collateral. Nothing guarantees the work. Floatline charges no protocol
        fee; each user pays BSC network gas.
      </p>
    </div>
  );
}

function ShowcaseSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading a negotiated job from the Floatline API" className="card rounded-frame border border-line bg-surface p-5 sm:p-8">
      <span className="skel block h-3 w-48 rounded-tag" />
      <span className="skel mt-6 block h-9 w-40 rounded-tag" />
      <span className="skel mt-8 block h-[46px] w-full" />
      <div className="mt-7 grid gap-4 md:grid-cols-2">
        <span className="skel block h-56" />
        <span className="skel block h-56" />
      </div>
      <span className="skel mt-8 block h-24 w-3/4" />
    </div>
  );
}

/** Jobs worth opening, best first: released after several asks, then released, then asked. */
function candidates(list: JobsList | null): string[] {
  const jobs = (list?.jobs ?? []).filter((j) => j.advance.asks > 0);
  const rank = (j: (typeof jobs)[number]) =>
    (some(j.advance.released) ? 4 : 0) + (j.advance.asks >= 2 ? 3 : 0) + (j.status === "Accepted" ? 1 : j.status === "Refunded" ? 0.5 : 0);
  return jobs
    .map((j, i) => ({ id: j.jobId, r: rank(j), i }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .slice(0, 3)
    .map((x) => x.id);
}

// The jobs here can still change (an operator starts work, a deadline passes): read again as often as
// the other live figures on the home page.
const LIVE_MS = 15000;

/** The job the showcase is built on, as it was read; null for the example. */
type Shown = { data: JobDetail; at?: number } | null;
const ENDED = new Set(["Accepted", "Refunded", "Cancelled"]);

export function Negotiation() {
  const list = useApi<JobsList>("/api/jobs?limit=50", LIVE_MS);
  const rules = useApi<Rules>("/api/rules");
  const health = useHealth();
  const tick = useNow(LIVE_MS);
  const links = !!health && EXPLORER_CHAINS.has(health.chainId);
  const ids = list?.state === "ok" ? candidates(list.data) : [];
  const d0 = useApi<JobDetail>(ids[0] ? `/api/jobs/${ids[0]}` : null, LIVE_MS);
  const d1 = useApi<JobDetail>(ids[1] ? `/api/jobs/${ids[1]}` : null, LIVE_MS);
  const d2 = useApi<JobDetail>(ids[2] ? `/api/jobs/${ids[2]}` : null, LIVE_MS);
  const details = [d0, d1, d2].slice(0, ids.length);
  const loading = !list || list.state === "loading" || details.some((d) => !d || d.state === "loading");
  const ready = details.flatMap((d) => (d?.state === "ok" ? [d] : []));
  let best: Shown = null;
  for (const d of ready) if (!best || score(d.data) > score(best.data)) best = d;
  // What is on screen: undefined before the first full read, null for the example. A refresh that
  // reorders the candidates changes the paths above, and a new path reads as loading: until it is
  // read, what is on screen stays. After that the job on screen stays while it is still a candidate
  // and has not ended, so a reorder does not swap it.
  const [shown, setShown] = useState<Shown | undefined>(undefined);
  const kept = shown ? ready.find((d) => d.data.jobId === shown.data.jobId && score(d.data) > 0 && !ENDED.has(d.data.status)) : undefined;
  const pick: Shown = kept ?? (best && score(best.data) > 0 ? best : null);
  if (!loading && pick !== shown) setShown(pick);
  const on = loading ? shown : pick;
  // time-based states (the idle-claim refund open, the deadline passed) by the chain's clock
  const now = on ? chainTime(tick, on.data.clock, on.at) : 0;
  const live = on ? fromDetail(atChainTime(on.data, now), now) : null;
  const why: Problem | "none" | null = list?.state === "problem" ? list.problem : "none";

  return (
    <Section id="negotiation" label="negotiation-title">
      <SplitHeader
        id="negotiation-title"
        title={<TwoTone a="The ask, in the open." b="Both records on the table." stack />}
        lead="The operator says how much it wants early and why. The customer sees both Agent ID records and the cap before it answers: release all, release part, or decline and suggest less. Every move is a transaction anyone can check."
      />
      <div className="mt-12 md:mt-[72px]">
        {on === undefined ? (
          <ShowcaseSkeleton />
        ) : live ? (
          <Showcase n={live} example={false} links={links} rules={rules?.state === "ok" ? rules.data : null} why={null} />
        ) : (
          <Showcase n={EXAMPLE_NEG} example links={false} rules={rules?.state === "ok" ? rules.data : null} why={why} />
        )}
      </div>
    </Section>
  );
}
