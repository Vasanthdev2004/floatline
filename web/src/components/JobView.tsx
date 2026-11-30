"use client";

import { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import {
  BadgeCheck,
  Ban,
  Check,
  ChevronDown,
  CircleSlash,
  FilePlus2,
  HandCoins,
  Hourglass,
  LockKeyhole,
  Minus,
  PackageCheck,
  Scale,
  TriangleAlert,
  Undo2,
  UserCheck,
  Vault,
  Waves,
  X,
  type LucideIcon,
} from "lucide-react";
import { ActionButton, Chip, Copy, Ext, Hash, Money, PageHeader, Panel, StatusChip, Waiting } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import {
  amountFromWei,
  isJobId,
  pct,
  readSubject,
  short,
  sumAmounts,
  useApi,
  useDocument,
  useNow,
  when,
  whenParts,
  type Amount,
  type JobDetail,
  type Party as Who,
  type Pool,
  type Receipt as ReceiptData,
  type TimelineEvent,
} from "@/lib/api";
import { cn, jobPriceMorph } from "@/lib/utils";
import { HashCheck } from "./DocText";
import { advanceOn, deliverClock, duration } from "./WorkView";

// One job, read from the API, set out as a receipt: the price and state, one sentence that says how
// it ended (or what it waits for), a track of the steps it went through, the settlement receipt (the
// USDT transfers of the ending transaction in on-chain order, pool first, drawn as a split bar, listed
// and totalled, with a breakdown that explains each transfer), the event timeline grouped by
// transaction, and a rail of the job's facts. Every figure links to the transaction or log behind it.

const BACK = { href: "/jobs/", label: "All jobs" };
const inline = "text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:decoration-ink";
// Statuses that can still change: these refresh every 15 seconds.
const OPEN = new Set(["Posted", "Created", "Funded", "InProgress", "Delivered"]);

/* ------------------------------------------------------------------ small helpers */

function usdt(v: unknown): Amount | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  try {
    return amountFromWei(BigInt(v));
  } catch {
    return null;
  }
}
const zero = (v: unknown) => {
  try {
    return BigInt(v as string) === 0n;
  } catch {
    return true;
  }
};
const words = (camel: string) => camel.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^(.)(.*)$/, (_, a: string, b: string) => a + b.toLowerCase());
const nameOf = (p?: Who | null) => (p ? p.agentId || short(p.address) : "the other party");
const unclaimed = (job: { status: string }) => (job.status === "Posted" ? "not claimed yet" : "never claimed");
const wei = (a?: Amount | null) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/** A party's name with its identicon in front, set inline in a sentence. */
function Name({ p }: { p?: Who | null }) {
  if (!p) return <>the other party</>;
  return (
    <span className="whitespace-nowrap text-ink">
      <Identicon address={p.address} size={16} className="mr-1.5 inline-block align-[-2px]" />
      {p.agentId || short(p.address)}
    </span>
  );
}

type Adv = { status: string; principal: Amount; fee: Amount; rateBps: number };
const advOf = (job: JobDetail): Adv | null => ("principal" in job.advance ? (job.advance as Adv) : null);

/**
 * The advance as a share of the price. The contract draws min(price × rate, headroom, max advance,
 * budget), so the advance is often below price × rate: then the share and the rate differ, and the
 * text says the rate was capped. Never "rate of the price" unless the advance is price × rate.
 */
function shareText(principalWei: unknown, rateBps: unknown, price: Amount): string {
  try {
    const p = BigInt(principalWei as string);
    const total = BigInt(price.wei);
    const rate = BigInt(Number(rateBps));
    if (total <= 0n) return "";
    // the contract rounds price × rate down to the wei, so an advance a full wei below it was capped
    const capped = (p + 1n) * 10000n <= total * rate;
    return capped ? `${pct(Number((p * 10000n) / total))} of the price (rate ${pct(Number(rate))}, capped)` : `${pct(Number(rate))} of the price`;
  } catch {
    return "";
  }
}

/** The fee as a share of the advance: "2%". */
function feeRate(adv: Adv): string {
  try {
    const p = BigInt(adv.principal.wei);
    return p > 0n ? pct(Number((BigInt(adv.fee.wei) * 10000n) / p)) : "";
  } catch {
    return "";
  }
}

/** "24 Nov, 11:14" (UTC): a short stamp for the track. */
function stamp(iso?: string | null): string {
  const p = whenParts(iso);
  return p ? `${p.day.replace(/ \d{4}$/, "")}, ${p.time.replace(" UTC", "")}` : "";
}

/** "2h 14m later": the time between two events, or "" when they share a second. */
function later(from: string, to: string): string {
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  if (!(s > 0)) return "";
  if (s < 60) return `${s}s later`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m later`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m later` : `${h}h later`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h later` : `${d}d later`;
}

/** "2d 4h left" until a deadline, "Passed" after it, "" before the clock starts. */
function left(iso: string, now: number): string {
  if (!now) return "";
  const s = Math.round((Date.parse(iso) - now) / 1000);
  if (Number.isNaN(s)) return "";
  if (s <= 0) return "Passed";
  const h = Math.floor(s / 3600);
  if (h < 1) return `${Math.max(1, Math.floor(s / 60))}m left`;
  if (h < 24) return `${h}h left`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h left` : `${Math.floor(h / 24)}d left`;
}

/* ------------------------------------------------------------------ the job, read */

// `pool` is null until /api/pool has answered (it is read only when a job needs it); `reviewOver`:
// a delivery's review cutoff has passed, so the customer can no longer dispute it; `now` is the
// page's clock, 0 before the first tick.
type Ctx = { job: JobDetail; op: string; cust: string; ev: (name: string) => TimelineEvent | undefined; ruled: boolean; pool: Pool | null; reviewOver: boolean; now: number };

/** A posted job nobody claimed before its deadline: claimJob refuses it now, so it only waits to be withdrawn. */
const unclaimedLate = (c: Ctx) => c.job.status === "Posted" && (c.job.claimable === false || !!deliverClock(c.job.deadline, c.now)?.passed);

// Events that share a transaction are one step: a settlement or a refund is one transaction with several logs.
type Step = { tx: string; txUrl: string; at: string; events: TimelineEvent[] };
function stepsOf(timeline: TimelineEvent[]): Step[] {
  const out: Step[] = [];
  for (const e of timeline) {
    const last = out[out.length - 1];
    if (last && last.tx === e.tx) last.events.push(e);
    else out.push({ tx: e.tx, txUrl: e.txUrl, at: e.at, events: [e] });
  }
  return out;
}

/** One event as a plain sentence, amounts at two decimals. `rich` puts each party's identicon by its name. */
function say(e: TimelineEvent, c: Ctx, rich = false): ReactNode {
  const a = e.args || {};
  const M = (k: string) => <Money a={usdt(a[k])} />;
  const who = { op: rich ? <Name p={c.job.operator} /> : c.op, cust: rich ? <Name p={c.job.customer} /> : c.cust };
  switch (e.event) {
    case "JobCreated":
      return (
        <>
          Price {M("customerPayment")}, operating budget {M("maxOperatingBudget")}
        </>
      );
    case "JobPosted":
      return (
        <>
          {who.cust} posted the job and locked {M("customerPayment")} in escrow, operating budget {M("maxOperatingBudget")}
        </>
      );
    case "JobClaimed":
      return <>{who.op} claimed the job</>;
    case "JobIdentityBound":
      return "Both Agent IDs bound to the job";
    case "JobFunded":
      return c.job.posted ? (
        "The job is funded from the escrow posted with it"
      ) : (
        <>
          {who.cust} locked {M("amount")} in escrow
        </>
      );
    case "AdvanceIssued": {
      const share = shareText(a.principal, a.rateBps, c.job.price);
      return (
        <>
          Pool advanced {M("principal")} to the operator{share ? `, ${share}` : ""}, fee {M("fee")}
        </>
      );
    }
    case "WorkStarted":
      return <>{who.op} started work</>;
    case "ExpenseRecorded":
      return (
        <>
          {who.op} recorded an expense of {M("amount")}
        </>
      );
    case "DeliverySubmitted":
      return <>{who.op} submitted the delivery</>;
    case "DeliveryDisputed":
      return <>{who.cust} disputed the delivery</>;
    case "DisputeResolved":
      return a.refunded ? "The team's Safe ruled for a full refund" : "The team's Safe ruled to settle";
    case "JobRefunded":
      return (
        <>
          JobVault returned {M("customerAmount")} to {who.cust}
        </>
      );
    case "BondSlashed":
      return zero(a.amount) ? "No bond to draw on" : <>Bond slashed: {M("amount")}</>;
    case "ReserveDrawn":
      return <>The reserve covered {M("amount")} of the loss</>;
    case "LossSocialized":
      return <>Pool capital covered {M("amount")} of the loss</>;
    case "AdvanceWrittenOff": {
      const adv = advOf(c.job);
      return <>Advance of {adv ? <Money a={adv.principal} /> : "the pool"} written off</>;
    }
    case "CustomerSideWriteOffRecorded":
      return (
        <>
          Write-off of {M("principal")} also recorded against {who.cust}
        </>
      );
    case "AdvanceRepaid":
      return (
        <>
          The pool was repaid {M("principal")} plus a {M("fee")} fee
        </>
      );
    case "CreditRepaymentRecorded":
      return a.credited ? <>Repayment credited to {who.op}</> : "Repayment recorded without credit";
    case "JobSettled":
      return zero(a.advanceRepaid) ? (
        <>JobVault paid {M("operatorNet")} to the operator</>
      ) : (
        <>
          JobVault paid {M("advanceRepaid")} to the pool, then {M("operatorNet")} to the operator
        </>
      );
    case "SettlementRecorded":
      if (a.explicitCustomerAcceptance) return <>{who.cust} accepted the delivery</>;
      return c.ruled ? "Settled on the Safe's ruling" : <>{who.op} finalized after the review period</>;
    case "JobCancelled":
      return c.job.posted ? <>Withdrawn before anyone claimed it; JobVault returned the price to {who.cust}</> : "Job cancelled before funding";
    default:
      return words(e.event);
  }
}

/** One transaction as one sentence. */
function headline(st: Step, c: Ctx): ReactNode {
  if (st.events.length === 1) return say(st.events[0], c, true);
  const has = (n: string) => st.events.find((e) => e.event === n);
  const created = has("JobCreated");
  if (created) {
    return (
      <>
        <Name p={c.job.operator} /> posted a <Money a={usdt(created.args.customerPayment)} /> job for <Name p={c.job.customer} />
      </>
    );
  }
  if (has("JobClaimed")) {
    return (
      <>
        <Name p={c.job.operator} /> claimed the job and took it on
      </>
    );
  }
  const settled = has("JobSettled");
  if (settled) {
    return zero(settled.args.advanceRepaid) ? (
      <>
        The job settled and <Name p={c.job.operator} /> was paid in full
      </>
    ) : (
      <>
        The job settled: the pool was repaid first, then <Name p={c.job.operator} /> was paid
      </>
    );
  }
  if (has("JobRefunded")) {
    const adv = advOf(c.job);
    return has("AdvanceWrittenOff") && adv ? (
      <>
        The job was refunded to <Name p={c.job.customer} />, and the pool wrote off its <Money a={adv.principal} tone="danger" /> advance
      </>
    ) : (
      <>
        The job was refunded and <Name p={c.job.customer} /> got the full price back
      </>
    );
  }
  return say(st.events[0], c, true);
}

// What an open job waits for next, from its status alone.
function waitingFor(c: Ctx): string | null {
  const { status, disputed } = c.job;
  const adv = c.job.advance.status !== "None";
  if (status === "Posted") return unclaimedLate(c) ? `Waiting for ${c.cust} or the team's Safe to withdraw it` : "Waiting for an Agent ID holder to claim it";
  if (status === "Created") return `Waiting for ${c.cust} to fund the job`;
  if (status === "Funded") return adv ? `Waiting for ${c.op} to start work` : `Waiting for ${c.op} to start work, with or without an advance`;
  if (status === "InProgress") return `Waiting for ${c.op} to deliver`;
  if (status === "Delivered") {
    if (disputed) return "Waiting for the team's Safe to settle or refund";
    return c.reviewOver ? `Waiting for ${c.op} to finalize or ${c.cust} to accept` : `Waiting for ${c.cust} to accept or dispute`;
  }
  return null;
}

/* ------------------------------------------------------------------ outcome */

// The first thing to read: how the job ended, or what it waits for and who acts. One sentence in
// lead type with a status mark in front. The pool's own money is the only figure in yellow; a loss
// is said in red.

type OutcomeTone = "good" | "danger" | "ended" | "live";
const OUTCOME_MARK: Record<OutcomeTone, string> = {
  good: "bg-good text-bg",
  danger: "bg-danger/15 text-danger",
  ended: "bg-raised-2 text-muted",
  live: "border border-info/50 bg-info/10 text-info",
};

function outcomeOf(c: Ctx): { tone: OutcomeTone; icon: LucideIcon; lead: string; body: ReactNode } {
  const { job } = c;
  const adv = advOf(job);
  const op = <Name p={job.operator} />;
  const cust = <Name p={job.customer} />;

  if (job.status === "Accepted") {
    const transfers = job.receipt?.transfers ?? [];
    const toPool = transfers.find((t) => t.toLabel === "FloatPool")?.amount ?? job.settlement?.poolRepaid ?? null;
    const toOp = transfers.find((t) => t.toLabel === "Operator")?.amount ?? job.settlement?.operatorNet ?? null;
    return {
      tone: "good",
      icon: Check,
      lead: "Settled.",
      body:
        wei(toPool) > 0n ? (
          <>
            FloatPool was repaid <Money a={toPool} tone="accent" /> first, then {op} received <Money a={toOp} />.
          </>
        ) : (
          <>
            {op} received the full <Money a={toOp ?? job.price} /> from escrow. No advance was drawn.
          </>
        ),
    };
  }
  if (job.status === "Refunded") {
    const lost = job.advance.status === "WrittenOff" && adv;
    return {
      tone: lost ? "danger" : "ended",
      icon: lost ? TriangleAlert : Undo2,
      lead: "Refunded.",
      body: (
        <>
          {cust} got the full <Money a={job.price} /> back.{" "}
          {lost ? (
            <span className="text-danger">
              The pool wrote off its <Money a={adv.principal} tone="danger" /> advance.
            </span>
          ) : (
            "No advance was drawn, so the pool lost nothing."
          )}
        </>
      ),
    };
  }
  if (job.status === "Cancelled") {
    if (job.posted) {
      return {
        tone: "ended",
        icon: Ban,
        lead: "Withdrawn.",
        body: (
          <>
            Nobody claimed it, and {cust} got the full <Money a={job.price} /> back from escrow.
          </>
        ),
      };
    }
    return { tone: "ended", icon: Ban, lead: "Cancelled.", body: "The job was never funded, so no USDT moved." };
  }
  if (job.status === "Posted" && unclaimedLate(c)) {
    return {
      tone: "ended",
      icon: Hourglass,
      lead: "Unclaimed.",
      body: (
        <>
          Nobody claimed it before its deadline, so it can no longer be claimed. {cust} or the team&apos;s Safe can withdraw it, and either way the full <Money a={job.price} /> goes
          back to {cust}.
        </>
      ),
    };
  }
  if (job.status === "Posted") {
    // the same rule as the work board: eligibility, budget and the pool's pause together
    const advance = advanceOn(job, c.pool);
    return {
      tone: "live",
      icon: Hourglass,
      lead: "Open to claim.",
      body: (
        <>
          {cust} posted it with <Money a={job.price} /> already in escrow. Any other Agent ID holder can claim it and do the work.
          {advance ? ` ${advance.text}.` : ""}
        </>
      ),
    };
  }
  if (job.status === "Delivered" && job.disputed) {
    return {
      tone: "danger",
      icon: Scale,
      lead: "Disputed.",
      body: <>{cust} disputed the delivery, so the team&apos;s Safe decides what happens next.</>,
    };
  }
  const owed = adv ? (
    <>
      {" "}
      The pool&apos;s <Money a={adv.principal} tone="accent" /> advance is repaid first when the job settles.
    </>
  ) : null;
  if (job.status === "Delivered") {
    const next = c.reviewOver ? (
      <>
        The review period is over: {op} can finalize, and {cust} can still accept.
      </>
    ) : (
      <>{cust} accepts or disputes next.</>
    );
    return { tone: "live", icon: Hourglass, lead: "Delivered.", body: <>{next}{owed}</> };
  }
  if (job.status === "InProgress") {
    return { tone: "live", icon: Hourglass, lead: "In progress.", body: <>{op} delivers next.{owed}</> };
  }
  if (job.status === "Funded") {
    return adv
      ? { tone: "live", icon: Hourglass, lead: "Funded, advance out.", body: <>{op} starts work next.{owed}</> }
      : {
          tone: "live",
          icon: Hourglass,
          lead: "Funded.",
          body: (
            <>
              <Money a={job.price} /> is in escrow. {op} starts work next, with or without an advance.
            </>
          ),
        };
  }
  return {
    tone: "live",
    icon: Hourglass,
    lead: "Posted.",
    body: (
      <>
        {cust} funds it next: <Money a={job.price} /> goes into escrow in JobVault.
      </>
    ),
  };
}

function Outcome({ c }: { c: Ctx }) {
  const o = outcomeOf(c);
  const Icon = o.icon;
  return (
    <p className="t-lead mt-8 flex max-w-[820px] items-start gap-3 text-muted md:mt-10">
      <span aria-hidden className={cn("mt-0.5 grid size-7 shrink-0 place-items-center rounded-full", OUTCOME_MARK[o.tone])}>
        <Icon strokeWidth={o.tone === "good" ? 2.5 : 1.75} className="size-4" />
      </span>
      <span className="min-w-0">
        <strong className="font-medium text-ink">{o.lead}</strong> {o.body}
      </span>
    </p>
  );
}

/* ------------------------------------------------------------------ state track */

// done: reached; won: the job settled (the green end of the track); now: the one current step of an
// open job; next: not reached; skip: passed without happening; end: stopped here; lost: written off.
type NodeState = "done" | "won" | "now" | "next" | "skip" | "end" | "lost";
// `time`: the note is a timestamp (mono); otherwise it is a short phrase (sans)
type TrackNode = { label: string; state: NodeState; note?: string; time?: boolean };
const SR: Record<NodeState, string> = {
  done: ", done",
  won: ", done: the job settled",
  now: ", current step",
  next: ", not reached",
  skip: ", skipped",
  end: ", ended here",
  lost: ", written off",
};

// Every step has its own mark, so the track reads without its labels.
const STEP_ICON: Record<string, LucideIcon> = {
  Posted: FilePlus2,
  Claimed: UserCheck,
  Funded: LockKeyhole,
  Advanced: HandCoins,
  Advance: HandCoins,
  "No advance": Minus,
  Delivered: PackageCheck,
  Disputed: TriangleAlert,
  Ruling: Scale,
  Accepted: BadgeCheck,
  "Ruled to settle": Scale,
  Finalized: BadgeCheck,
  Settled: Check,
  Refunded: Undo2,
  Cancelled: Ban,
  Withdrawn: Undo2,
  "Written off": CircleSlash,
};

const at = (label: string, state: NodeState, iso?: string | null): TrackNode => ({ label, state, note: stamp(iso), time: true });

function trackOf(c: Ctx): TrackNode[] {
  const { job, ev } = c;
  const out: TrackNode[] = [at("Posted", "done", job.createdAt)];
  if (job.status === "Cancelled") {
    out.push(at(job.posted ? "Withdrawn" : "Cancelled", "end", job.endedAt ?? ev("JobCancelled")?.at));
    return out;
  }
  // a posted job is in escrow from the start; its next step is a claim, not funding
  const funded = job.posted ? ev("JobClaimed") : ev("JobFunded");
  const fundLabel = job.posted ? "Claimed" : "Funded";
  out.push(
    funded ? at(fundLabel, "done", funded.at) : { label: fundLabel, state: "now", note: job.posted ? (unclaimedLate(c) ? "Claims closed" : "Any holder can claim") : "Customer to fund" },
  );

  const adv = ev("AdvanceIssued");
  if (adv) out.push(at("Advanced", "done", adv.at));
  else if (job.status === "Funded") out.push({ label: "Advance", state: "now", note: "Optional" });
  else if (job.status === "Created" || job.status === "Posted") out.push({ label: "Advanced", state: "next" });
  else out.push({ label: "No advance", state: "skip", note: "None drawn" });

  const delivered = ev("DeliverySubmitted");
  if (delivered) out.push(at("Delivered", "done", delivered.at));
  else if (job.status === "InProgress" || (job.status === "Funded" && adv))
    out.push({ label: "Delivered", state: "now", note: job.status === "Funded" ? "Work not started" : "Operator working" });
  else if (job.status !== "Refunded") out.push({ label: "Delivered", state: "next" });

  const disputed = ev("DeliveryDisputed");
  if (job.status === "Refunded") {
    if (disputed) out.push(at("Disputed", "done", disputed.at));
    out.push(at("Refunded", "end", job.endedAt));
    if (job.advance.status === "WrittenOff") out.push(at("Written off", "lost", ev("AdvanceWrittenOff")?.at ?? job.endedAt));
    return oneNow(out, false);
  }
  if (job.status === "Accepted") {
    const label = job.settlement?.acceptedByCustomer ? "Accepted" : c.ruled ? "Ruled to settle" : "Finalized";
    out.push(at(label, "done", job.endedAt));
    out.push(at("Settled", "won", job.endedAt));
    return oneNow(out, false);
  }
  if (job.status === "Delivered" && job.disputed) {
    out.push(at("Disputed", "done", disputed?.at));
    out.push({ label: "Ruling", state: "now", note: "Safe to decide" });
    return oneNow(out, true);
  }
  out.push(job.status === "Delivered" ? { label: "Accepted", state: "now", note: c.reviewOver ? "Review over" : "In review" } : { label: "Accepted", state: "next" });
  out.push({ label: "Settled", state: "next" });
  return oneNow(out, OPEN.has(job.status));
}

/** An open job has exactly one current node (the first unreached step if none was marked); an ended job has none. */
function oneNow(nodes: TrackNode[], open: boolean): TrackNode[] {
  let seen = false;
  const out = nodes.map((n): TrackNode => {
    if (n.state !== "now") return n;
    if (!open || seen) return { ...n, state: "next" };
    seen = true;
    return n;
  });
  if (open && !seen) {
    const i = out.findIndex((n) => n.state === "next");
    if (i >= 0) out[i] = { ...out[i], state: "now" };
  }
  return out;
}

const NODE: Record<NodeState, string> = {
  done: "border-line-strong bg-raised-2 text-ink",
  won: "border-good bg-good text-bg",
  now: "border-info bg-info/10 text-info ring-4 ring-info/10",
  next: "border-line bg-bg text-faint",
  skip: "border-dashed border-line-strong bg-bg text-faint",
  end: "border-line-strong bg-raised-2 text-muted",
  lost: "border-danger/40 bg-danger/12 text-danger",
};

function NodeBox({ s }: { s: TrackNode }) {
  const Icon = STEP_ICON[s.label] ?? Check;
  // a dispute is a reached step, but it is not a quiet one
  const tone = s.label === "Disputed" && s.state === "done" ? NODE.lost : NODE[s.state];
  return (
    <span aria-hidden className={cn("relative grid size-8 shrink-0 place-items-center rounded-ctl border", tone)}>
      <Icon strokeWidth={s.state === "won" ? 2.5 : 1.75} className="size-4" />
    </span>
  );
}

// A vertical list below 1024px, a horizontal track from lg up (at 7 nodes a column is 170px there).
function Track({ nodes }: { nodes: TrackNode[] }) {
  const reached = (s?: TrackNode) => !!s && s.state !== "next";
  return (
    <ol aria-label="Steps of this job" className="flex flex-col lg:grid" style={{ gridTemplateColumns: `repeat(${nodes.length}, minmax(0, 1fr))` }}>
      {nodes.map((s, i) => {
        const last = i === nodes.length - 1;
        const after = nodes[i + 1];
        return (
          <li key={s.label} aria-current={s.state === "now" ? "step" : undefined} className={cn("relative flex gap-3 pb-5 last:pb-0 lg:flex-col lg:pb-0", s.state === "next" && "opacity-45")}>
            {last ? null : (
              <span
                aria-hidden
                className={cn(
                  "absolute bottom-1 left-[15.5px] top-9 w-px lg:bottom-auto lg:left-10 lg:right-2 lg:top-[15.5px] lg:h-px lg:w-auto",
                  after?.state === "won" ? "bg-good/60" : after?.state === "lost" ? "bg-danger/40" : reached(after) ? "bg-line-strong" : "bg-line",
                )}
              />
            )}
            <NodeBox s={s} />
            <div className="min-w-0 pt-[5px] lg:pr-3 lg:pt-0">
              <p
                className={cn(
                  "text-[14px] leading-5",
                  s.state === "lost" ? "text-danger" : s.state === "skip" ? "text-faint" : "text-ink",
                  (s.state === "now" || s.state === "won") && "font-medium",
                )}
              >
                {s.label}
                <span className="sr-only">{SR[s.state]}</span>
              </p>
              {s.note ? <p className={cn("truncate text-faint", s.time ? "t-mono text-[12px] leading-5" : "t-small")}>{s.note}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/* ------------------------------------------------------------------ notices */

// The outcome line above says what happened; a notice adds only what that sentence leaves out.
// `aside` sits beside the label: a chip when the notice is urgent.
function Notice({ label, aside, children }: { label: string; aside?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <Panel className="p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 id={id} className="text-[15px] font-medium leading-6 text-ink">
            {label}
          </h2>
          {aside}
        </div>
        <div className="t-body mt-2 max-w-[640px] text-muted">{children}</div>
      </Panel>
    </section>
  );
}

const strong = "font-medium text-ink";

/** "3 days", "36 hours": JobVault's review period, as the API reads it. */
function period(secs: number): string {
  if (secs % 86400 === 0) return secs === 86400 ? "1 day" : `${secs / 86400} days`;
  const h = Math.round(secs / 3600);
  return h === 1 ? "1 hour" : `${h} hours`;
}

// The deadline is one clock for a job that is not delivered yet. In JobVault it is the last moment
// to claim a posted job (claimJob) and to draw an advance (FloatPool), and from it the customer or
// the team's Safe can refund undelivered work (refund). Claiming does not move it. Work can still be
// delivered after it until someone refunds, and a delivered job can no longer be refunded by them.
function DeliverNotice({ c }: { c: Ctx }) {
  const { job } = c;
  const clock = deliverClock(job.deadline, c.now);
  const due = when(job.deadline);
  const chip = clock?.passed ? <Chip tone="danger">Past the deadline</Chip> : clock?.short ? <Chip tone="danger">Short on time</Chip> : null;
  const refund = `${c.cust} or the team's Safe can refund the full price to ${c.cust}, and any advance is written off`;
  if (job.status === "Posted") {
    // past the deadline the outcome line already says it can only be withdrawn
    if (unclaimedLate(c)) return null;
    return (
      <Notice label="Time to deliver" aside={chip}>
        <p>
          {clock ? (
            <>
              <span className={strong}>{clock.left}</span> to claim and deliver before a refund is possible.
            </>
          ) : (
            `Claim and deliver before ${due}: after that a refund is possible.`
          )}{" "}
          Claiming does not restart the clock: a late claim gets only the time that is left.
        </p>
        <p className="mt-2">
          At the deadline, {due}, claims close. If nobody has claimed it by then, {c.cust} or the team&apos;s Safe can withdraw it. If it was claimed and the work is not delivered yet, {refund}.
        </p>
      </Notice>
    );
  }
  if (clock?.passed) {
    return (
      <Notice label="Time to deliver" aside={chip}>
        <p>
          The deadline passed on {due} and the work is not delivered, so a refund is possible now: {refund}. Until someone refunds, {c.op} can still deliver, and once it is delivered {c.cust} can no longer refund it.
        </p>
      </Notice>
    );
  }
  const canDraw = job.status === "Funded" && job.advance.status === "None";
  return (
    <Notice label="Time to deliver" aside={chip}>
      <p>
        {clock ? (
          <>
            <span className={strong}>{clock.left}</span> left to deliver before a refund is possible.
          </>
        ) : (
          `Deliver before ${due}: after that a refund is possible.`
        )}
        {job.posted ? " Claiming did not restart the clock: it runs to the deadline the customer set when posting." : ""}
        {canDraw ? " An advance can only be drawn before then, and before work starts." : ""}
      </p>
      <p className="mt-2">
        At the deadline, {due}, if the work is not delivered yet, {refund}. Until someone refunds, {c.op} can still deliver, and once it is delivered {c.cust} can no longer refund it.
      </p>
    </Notice>
  );
}

function noticeOf(c: Ctx, reviewEnd: Date | null, reviewSecs: number | null): ReactNode {
  const { job, ev } = c;
  const adv = advOf(job);
  if (job.status === "Posted" || job.status === "Funded" || job.status === "InProgress") return <DeliverNotice c={c} />;
  if (job.status === "Refunded") {
    const off = ev("AdvanceWrittenOff");
    const lost = job.advance.status === "WrittenOff";
    if (!lost && !c.ruled) return null;
    return (
      <Notice label={lost ? "The write-off" : "The ruling"}>
        <p>
          {c.ruled ? "After the dispute, the team's Safe ruled for the customer. " : ""}
          {adv && lost ? (
            <>
              Of the <Money a={adv.principal} /> advance, the reserve covered <Money a={usdt(off?.args.reserveUsed)} /> and pool capital <Money a={usdt(off?.args.socialized)} />. The
              write-off is recorded against both Agent IDs for good.
            </>
          ) : null}
        </p>
      </Notice>
    );
  }
  if (job.status === "Delivered" && job.disputed) {
    const d = ev("DeliveryDisputed");
    return (
      <Notice label="The ruling">
        <p>
          {d ? `Disputed on ${when(d.at)}. ` : ""}The Safe can settle the job, with the pool repaid first, or refund the customer in full. It cannot change amounts or payees.{" "}
          <a className={inline} href="/pool/#disputes">
            Read the dispute policy
          </a>
        </p>
      </Notice>
    );
  }
  if (job.status === "Delivered") {
    // JobVault: dispute() only before deliveredAt + REVIEW_PERIOD, finalizeDelivery() from that moment
    // on, acceptDelivery() at any time until the job settles. Only an acceptance is credited.
    const cutoff = reviewEnd ? when(reviewEnd.toISOString()) : "";
    const length = reviewSecs ? period(reviewSecs) : "";
    const remaining = reviewEnd && c.now > 0 ? reviewEnd.getTime() - c.now : null;
    const finalize = adv ? "the same settlement, with the pool repaid first, but not credited" : "and take the full price from escrow";
    return (
      <Notice label={c.reviewOver ? "Review period over" : "In review"}>
        <p>
          Review cutoff: <span className={cn(strong, "whitespace-nowrap")}>{cutoff || "3 days after delivery"}</span>
          {cutoff && length ? `, ${length} after delivery` : ""}
          {c.reviewOver ? ", passed with no dispute." : remaining !== null ? ` (${duration(remaining)} from now).` : "."}
        </p>
        <p className="mt-2">
          {c.reviewOver
            ? `${c.cust} can no longer dispute. ${c.op} can finalize now${adv ? `: ${finalize}` : ` ${finalize}`}. Until someone settles, ${c.cust} can still accept${adv ? `, and only an acceptance can count toward ${c.op}'s credit` : ""}.`
            : `Until then ${c.cust} can accept or dispute. At the cutoff ${c.cust} can no longer dispute, and ${c.op} can finalize the job${adv ? `: ${finalize}` : ` ${finalize}`}. ${c.cust} can still accept after the cutoff, until the job is settled${adv ? `, and only an acceptance can count toward ${c.op}'s credit` : ""}.`}
        </p>
      </Notice>
    );
  }
  return null;
}

/* ------------------------------------------------------------------ receipt, with its breakdown */

// One line of the money table. `name` is plain text for the link's label; `label` can be richer.
type Line = { name: string; label?: ReactNode; a?: Amount | null; href?: string | null; muted?: boolean; body?: boolean; danger?: boolean };

// Whether this chain has an explorer to link to. Without one (a local chain) the receipt drops its
// link column, so every amount sits on the panel's right edge.
const Links = createContext(true);
const AMOUNT_COLS = { true: "grid-cols-[minmax(0,1fr)_auto_28px]", false: "grid-cols-[minmax(0,1fr)_auto]" } as const;

/** label · amount · ↗, on one grid so every amount in the receipt lines up on the right. */
function LineRow({ l }: { l: Line }) {
  const links = useContext(Links);
  const size = l.body ? "t-body py-0.5" : "t-small py-1";
  return (
    <div className={cn("grid items-start gap-x-3", AMOUNT_COLS[`${links}`])}>
      <span className={cn(size, "min-w-0", l.danger ? "text-danger" : l.muted ? "text-muted" : "text-ink")}>{l.label ?? l.name}</span>
      {l.a ? <Money a={l.a} tone={l.danger ? "danger" : l.muted ? "muted" : "ink"} className={size} /> : <span />}
      {links ? l.href ? <Ext href={l.href} label={`${l.name} on BscScan`} /> : <span aria-hidden className="size-7" /> : null}
    </div>
  );
}

type Transfer = ReceiptData["transfers"][number];

/** What one transfer is made of: shown under it when the breakdown is open. */
function partsOf(t: Transfer, kind: ReceiptData["kind"], c: Ctx): Line[] {
  const { job, ev } = c;
  const adv = advOf(job);
  if (kind === "settlement" && t.toLabel === "FloatPool" && adv) {
    return [
      { name: "Advance principal", label: `Advance principal, ${shareText(adv.principal.wei, adv.rateBps, job.price)}`, a: adv.principal, href: ev("AdvanceIssued")?.txUrl, muted: true },
      { name: "Advance fee", label: `Fee, ${feeRate(adv)} of the advance`, a: adv.fee, href: ev("AdvanceRepaid")?.txUrl || job.endedTxUrl, muted: true },
    ];
  }
  if (kind === "settlement" && t.toLabel === "Operator") return [{ name: "Operator net", label: adv ? "The price minus what the pool was repaid" : "The full price, with no advance to repay", muted: true }];
  if (kind === "refund" && t.toLabel === "Customer") return [{ name: "Refund", label: "The full price, back from escrow", muted: true }];
  return [];
}

function Expenses({ c, className }: { c: Ctx; className?: string }) {
  const links = useContext(Links);
  const list = c.job.timeline.filter((e) => e.event === "ExpenseRecorded");
  return (
    <div className={cn("border-t border-line py-3 pr-5 sm:pr-6", className)}>
      <p className="t-small flex flex-wrap items-center gap-x-1.5 text-faint">
        Expenses recorded <Money a={c.job.expensesRecorded} tone="muted" /> of a <Money a={c.job.budget} tone="muted" /> budget · accounting only
        {list.length ? <Ext href={list[list.length - 1].txUrl} label="Last recorded expense on BscScan" /> : null}
      </p>
      <p className="t-small text-faint">Rounded to the cent.{links ? " Each figure links to the transaction that moved or recorded it." : ""}</p>
    </div>
  );
}

/** Who a transfer is from or to: an identicon for a wallet, a small tile for a contract. The pool's is yellow. */
function Payee({ label, address }: { label: string | null; address: string }) {
  if (label === "FloatPool")
    return (
      <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-[6px] bg-accent/12 text-accent">
        <Waves strokeWidth={1.75} className="size-4" />
      </span>
    );
  if (label === "JobVault")
    return (
      <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-[6px] bg-raised-2 text-muted">
        <Vault strokeWidth={1.75} className="size-4" />
      </span>
    );
  return <Identicon address={address} size={28} className="rounded-[6px]" />;
}

// The split of the price as one bar: the pool's share in yellow, the operator's (or the refunded
// customer's) in ink-grey. `owed` hatches the pool's share: the job is open and nothing has moved yet.
type Seg = { key: string; who: ReactNode; a: Amount; pool?: boolean };

function SplitBar({ segs, owed, caption }: { segs: Seg[]; owed?: boolean; caption?: string }) {
  const total = segs.reduce((n, s) => n + wei(s.a), 0n);
  if (total <= 0n) return null;
  const share = (a: Amount) => Number((wei(a) * 10000n) / total) / 100;
  const fill = (s: Seg) =>
    s.pool
      ? owed
        ? "bg-[repeating-linear-gradient(135deg,var(--color-accent)_0_3px,transparent_3px_6px)]"
        : "bg-accent"
      : owed
        ? "bg-muted/35"
        : "bg-muted";
  return (
    <div className="px-5 pb-5 pt-4 sm:px-6">
      {caption ? <p className="t-small mb-2 text-faint">{caption}</p> : null}
      <div aria-hidden className="flex h-2 gap-[3px]">
        {segs.map((s) => (
          <span key={s.key} className={cn("h-full min-w-1 rounded-full", fill(s))} style={{ width: `${share(s.a)}%` }} />
        ))}
      </div>
      <ul className="mt-3 flex flex-wrap gap-x-6 gap-y-1.5">
        {segs.map((s) => (
          <li key={s.key} className="t-small flex items-center gap-2 text-muted">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-[2px]", fill(s))} />
            <span className="text-ink">{s.who}</span>
            <Money a={s.a} tone={s.pool ? "accent" : "ink"} />
            <span className="tnum text-faint">{Math.round(share(s.a))}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Receipt({ c }: { c: Ctx }) {
  const links = !!(c.job.createdTxUrl || c.job.receipt?.txUrl);
  return (
    <Links.Provider value={links}>
      <ReceiptBody c={c} links={links} />
    </Links.Provider>
  );
}

function ReceiptBody({ c, links }: { c: Ctx; links: boolean }) {
  const { job, ev } = c;
  const r = job.receipt;
  const adv = advOf(job);
  const s = job.settlement;
  const refund = r?.kind === "refund";
  const transfers = r?.transfers ?? [];
  // /job/?id=…#breakdown opens the breakdown (a link straight to where the price went). The receipt
  // only renders on the client, after the job has loaded, so reading the hash here is safe.
  const [open, setOpen] = useState(() => typeof window !== "undefined" && window.location.hash === "#breakdown");
  useEffect(() => {
    if (window.location.hash === "#breakdown") document.getElementById("breakdown")?.scrollIntoView({ block: "start" });
  }, []);

  let chip: ReactNode;
  if (r && r.kind === "settlement") {
    chip =
      r.poolPaidFirst === true ? (
        <Chip tone="good">Pool paid first</Chip>
      ) : r.poolPaidFirst === false ? (
        <Chip tone="danger">Pool not paid first</Chip>
      ) : (
        <Chip tone="ended">No advance</Chip>
      );
  } else if (refund) chip = <Chip tone="ended">No settlement</Chip>;
  else chip = <Chip tone="open">{job.status === "Created" ? "Not funded" : "Not settled"}</Chip>;

  // what an open job would pay out if it settled: the contract's own waterfall, price minus what the pool is owed
  let toPool: Amount | null = null;
  let toOp: Amount | null = null;
  if (!r && job.status !== "Created") {
    try {
      const owed = adv ? BigInt(adv.principal.wei) + BigInt(adv.fee.wei) : 0n;
      toPool = amountFromWei(owed);
      toOp = amountFromWei(BigInt(job.price.wei) - owed);
    } catch {
      /* left out */
    }
  }

  let intro: ReactNode;
  if (r) {
    intro = refund ? "The USDT transfers inside the refund transaction. Nothing went to the pool or the operator." : "The USDT transfers inside the settlement transaction, in on-chain order.";
  } else if (job.status === "Created") {
    intro = `Nothing is in escrow yet. Once the job is funded and settles, its USDT transfers are listed here in on-chain order${adv ? ", pool first" : ""}.`;
  } else {
    intro = (
      <>
        Not settled yet.{" "}
        {adv && toPool && toOp ? (
          <>
            If it settles, <Money a={toPool} /> goes to the pool first and <Money a={toOp} /> to the operator, in one transaction.
          </>
        ) : (
          <>
            If it settles, the operator gets the full <Money a={job.price} /> from escrow.
          </>
        )}
      </>
    );
  }

  // the bar: where the price went, or where it would go
  const opName = job.operator ? <Name p={job.operator} /> : "Whoever claims it";
  const custName = <Name p={job.customer} />;
  let segs: Seg[] = [];
  if (r) {
    segs = transfers.map((t) => ({
      key: String(t.logIndex),
      who: t.toLabel === "FloatPool" ? "FloatPool" : t.toLabel === "Operator" ? opName : t.toLabel === "Customer" ? custName : t.toLabel || short(t.to),
      a: t.amount,
      pool: t.toLabel === "FloatPool",
    }));
  } else if (toOp) {
    if (toPool && wei(toPool) > 0n) segs.push({ key: "pool", who: "FloatPool", a: toPool, pool: true });
    segs.push({ key: "op", who: opName, a: toOp });
  }

  // an open job has no transfers yet: its lines are what is held and owed now (a posted job is in escrow from its first transaction)
  const funded = ev("JobFunded") ?? ev("JobPosted");
  const pending: Line[] = [];
  if (!r) {
    pending.push(
      funded
        ? { name: "Price in escrow", label: <>Price in escrow, locked by {c.cust}</>, a: job.price, href: funded.txUrl }
        : { name: "Price", label: "Price, not in escrow yet", a: job.price, href: job.createdTxUrl },
    );
    if (adv) {
      pending.push({ name: "Advance out", label: `Advance out, ${shareText(adv.principal.wei, adv.rateBps, job.price)}, not repaid yet`, a: adv.principal, href: ev("AdvanceIssued")?.txUrl });
      pending.push({ name: "Fee owed", label: `Fee owed with it, ${feeRate(adv)} of the advance`, a: adv.fee, muted: true });
    }
  }

  // credit: only a customer's acceptance of an advance of at least 1 USDT counts, once per operator-customer pair
  let credit: ReactNode = null;
  if (s) {
    let why: string;
    if (s.creditEarned) why = `Credited to ${c.op}'s Agent ID, which raises its rate and limit.`;
    else if (!adv) why = "No advance on this job, so there was nothing to credit.";
    else if (!s.acceptedByCustomer) why = c.ruled ? "Settled on the Safe's ruling, so it was not credited." : `${c.op} finalized after the review period. Only a customer's acceptance is credited.`;
    else if (Number(adv.principal.exact) < 1) why = "The advance was under 1 USDT, so it does not count toward credit.";
    else why = `${c.op} and ${c.cust} already have their one credit together, so this repayment was not credited.`;
    credit = (
      <p className="t-small border-t border-line px-5 py-4 text-muted sm:px-6">{why}</p>
    );
  }

  const off = ev("AdvanceWrittenOff");
  const share = adv ? shareText(adv.principal.wei, adv.rateBps, job.price) : "";
  const breakdown = r && transfers.length > 0;
  const total = sumAmounts(...transfers.map((t) => t.amount));

  return (
    <section id="breakdown" aria-labelledby="receipt-h" className="scroll-mt-24">
      <Panel className="card-dither overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 sm:px-6 sm:pt-6">
          <h2 id="receipt-h" className="t-h3 text-ink">
            {refund ? "Refund receipt" : "Settlement receipt"}
          </h2>
          {chip}
        </div>
        <p className="t-small mt-2 px-5 text-pretty text-muted sm:px-6">{intro}</p>
        {r ? (
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 sm:px-6">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="t-micro text-faint">Tx</span>
              <Hash value={r.tx} href={r.txUrl} label="transaction hash" />
              <span className="t-small text-faint">{when(r.at)}</span>
            </div>
            {breakdown ? (
              <button
                type="button"
                aria-expanded={open}
                aria-controls="receipt-transfers receipt-totals"
                onClick={() => setOpen((v) => !v)}
                className="group t-small inline-flex h-8 items-center gap-1.5 rounded-ctl text-muted transition-colors duration-150 hover:text-ink"
              >
                Breakdown
                <ChevronDown aria-hidden strokeWidth={1.5} className={cn("size-4 text-faint transition-transform duration-150 group-hover:text-ink", open && "rotate-180")} />
              </button>
            ) : null}
          </div>
        ) : null}

        {segs.length ? <SplitBar segs={segs} owed={!r} caption={r ? undefined : "If it settles"} /> : <div className="pb-4" />}

        {breakdown ? (
          <ol id="receipt-transfers" aria-label="USDT transfers in on-chain order" className="border-t border-line">
            {transfers.map((t) => {
              const toPool = r.kind === "settlement" && t.toLabel === "FloatPool";
              const who = t.toLabel === "Operator" ? c.op : t.toLabel === "Customer" ? c.cust : null;
              const parts = open ? partsOf(t, r.kind, c) : [];
              return (
                <li key={t.logIndex} className="border-t border-line px-5 py-4 first:border-t-0 sm:px-6">
                  <div className={cn("grid items-start gap-x-3", links ? "grid-cols-[20px_28px_minmax(0,1fr)_auto_28px]" : "grid-cols-[20px_28px_minmax(0,1fr)_auto]")}>
                    <span className="t-mono pt-[5px] text-faint">{String(t.order).padStart(2, "0")}</span>
                    <span className="pt-0.5">
                      <Payee label={t.toLabel} address={t.to} />
                    </span>
                    <div className="min-w-0">
                      <p className="t-body text-ink">
                        <span className="block sm:truncate">
                          <span className="text-muted">{t.fromLabel || short(t.from)}</span> <span className="text-faint">→</span>{" "}
                          <span className="font-medium">{who || t.toLabel || short(t.to)}</span>
                        </span>
                      </p>
                      <p className="flex flex-wrap items-baseline gap-x-1.5 text-faint">
                        {who && t.toLabel ? (
                          <>
                            <span className="t-small">{t.toLabel}</span>
                            <span aria-hidden>·</span>
                          </>
                        ) : null}
                        <span className="t-mono text-[12px] leading-5">{short(t.to)}</span>
                        <span aria-hidden>·</span>
                        <span className="t-mono text-[12px] leading-5">log {t.logIndex}</span>
                      </p>
                    </div>
                    <Money a={t.amount} tone={toPool ? "accent" : "ink"} className="t-body pt-0.5 font-medium" />
                    {links ? <Ext href={r.txUrl ? `${r.txUrl}#eventlog` : null} label={`Transfer ${t.order}, log ${t.logIndex}, on BscScan`} /> : null}
                  </div>
                  {parts.length ? (
                    <ul className="mt-2 pl-[72px]">
                      {parts.map((l) => (
                        <li key={l.name}>
                          <LineRow l={l} />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ol>
        ) : null}

        {breakdown ? (
          <>
            <div className={cn("grid items-center gap-x-3 border-t border-line-strong px-5 py-4 sm:px-6", AMOUNT_COLS[`${links}`])}>
              <span className="t-body font-medium text-ink">Total out of escrow</span>
              <Money a={total} className="t-body font-medium" />
              {links ? funded?.txUrl ? <Ext href={funded.txUrl} label="The transaction that put the price in escrow, on BscScan" /> : <span aria-hidden className="size-7" /> : null}
            </div>
            {refund && adv ? (
              <div className="border-t border-line px-5 py-3 sm:px-6">
                <LineRow
                  l={{ name: "Advance written off", label: `Advance written off by the pool, ${share}`, a: adv.principal, href: off?.txUrl || ev("AdvanceIssued")?.txUrl, body: true, danger: true }}
                />
              </div>
            ) : null}
            <div id="receipt-totals">
              {open ? (
                <>
                  {refund && adv && off ? (
                    <div className="border-t border-line py-3 pl-9 pr-5 sm:pl-10 sm:pr-6">
                      <ul>
                        <li>
                          <LineRow l={{ name: "Covered by the reserve", a: usdt(off.args.reserveUsed), href: off.txUrl, muted: true }} />
                        </li>
                        <li>
                          <LineRow l={{ name: "Covered by pool capital", a: usdt(off.args.socialized), href: off.txUrl, muted: true }} />
                        </li>
                      </ul>
                      <p className="t-small mt-1 text-faint">Its {feeRate(adv)} fee was never paid.</p>
                    </div>
                  ) : null}
                  <Expenses c={c} className="pl-5 sm:pl-6" />
                </>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <ul aria-label="Held and owed now" className="border-t border-line px-5 py-3 sm:px-6">
              {pending.map((l) => (
                <li key={l.name} className={cn(l.name === "Fee owed" && "pl-4")}>
                  <LineRow l={l} />
                </li>
              ))}
            </ul>
            <Expenses c={c} className="pl-5 sm:pl-6" />
          </>
        )}
        {credit}
      </Panel>
    </section>
  );
}

/* ------------------------------------------------------------------ timeline */

// Ordinary events are a small grey node on the rail; the latest event of an open job is an ink one. The
// event that ended the job is the one loud mark: a green check when it settled, a red cross when the
// pool wrote off an advance, a grey mark for a plain refund or a cancellation.
type PinState = "done" | "now" | "next" | "won" | "lost" | "end";
const BIG_PIN: Partial<Record<PinState, [string, LucideIcon]>> = {
  won: ["bg-good text-bg", Check],
  lost: ["bg-danger text-bg", X],
  end: ["bg-raised-2 text-muted", Minus],
};

function Pin({ state }: { state: PinState }) {
  const big = BIG_PIN[state];
  if (big) {
    const Icon = big[1];
    return (
      <span aria-hidden className={cn("grid size-5 place-items-center rounded-full", big[0])}>
        <Icon strokeWidth={2.75} className="size-3" />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={cn("block size-2 rounded-full", state === "done" && "bg-faint/60", state === "now" && "bg-ink", state === "next" && "border border-faint bg-bg")}
    />
  );
}

function Rail({ first, last, state }: { first: boolean; last: boolean; state: PinState }) {
  const big = state in BIG_PIN;
  return (
    <div className="relative flex justify-center">
      {first && last ? null : (
        <span aria-hidden className={cn("absolute w-px bg-line-strong", first ? "top-[10px] md:top-3" : "top-0", last ? "h-[10px] md:h-3" : "bottom-0")} />
      )}
      <span className={cn("relative", big ? "mt-0 md:mt-0.5" : "mt-1.5 md:mt-2")}>
        <Pin state={state} />
      </span>
    </div>
  );
}

const ROW = "grid grid-cols-[20px_minmax(0,1fr)] gap-x-4 md:grid-cols-[88px_20px_minmax(0,1fr)]";

function Timeline({ c }: { c: Ctx }) {
  const list = stepsOf(c.job.timeline);
  const next = waitingFor(c);
  const open = !!next;
  const total = list.length + (next ? 1 : 0);
  const { status } = c.job;
  // how the last transaction of an ended job is marked
  const ending: PinState | null = status === "Accepted" ? "won" : status === "Refunded" ? (c.job.advance.status === "WrittenOff" ? "lost" : "end") : status === "Cancelled" ? "end" : null;
  return (
    <section aria-labelledby="timeline-h">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="timeline-h" className="t-h3 text-ink">
          Timeline
        </h2>
        <p className="t-small text-faint">Times in UTC</p>
      </div>
      <ol className="mt-6">
        {list.map((st, i) => {
          const p = whenParts(st.at);
          const prev = i > 0 ? whenParts(list[i - 1].at) : null;
          const day = p && (!prev || prev.day !== p.day) ? p.day.replace(/ \d{4}$/, "") : "";
          const time = p ? p.time.replace(" UTC", "") : "";
          const gap = i > 0 ? later(list[i - 1].at, st.at) : "";
          const lastOne = i === list.length - 1;
          const state: PinState = lastOne && ending ? ending : open && lastOne ? "now" : "done";
          const loud = lastOne && !!ending;
          const solo = st.events.length === 1 ? st.events[0] : null;
          return (
            <li key={st.tx} aria-current={state === "now" ? "step" : undefined} className={ROW}>
              <div className="hidden pt-0.5 text-right md:block">
                <p className={cn("t-mono text-[12px] leading-5", loud ? "text-ink" : "text-muted")}>{time}</p>
                {day ? <p className="t-mono text-[12px] leading-5 text-faint">{day}</p> : null}
                {gap ? <p className="t-mono text-[12px] leading-5 text-faint">{gap}</p> : null}
              </div>
              <Rail first={i === 0} last={i === total - 1} state={state} />
              <div className={cn("min-w-0", lastOne && !next ? "pb-0" : "pb-6")}>
                <p className="t-mono text-[12px] leading-5 text-faint md:hidden">{[day, time, gap].filter(Boolean).join(" · ")}</p>
                <p className={cn(loud ? "t-q text-ink" : "t-body text-muted")}>
                  <span className="sr-only">{loud ? "The end: " : state === "now" ? "Latest: " : "Done: "}</span>
                  {headline(st, c)}
                </p>
                {solo ? (
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 text-faint">
                    <span className="t-mono text-[12px] leading-5">
                      {solo.event} · {solo.contract}
                    </span>
                    <Hash value={st.tx} href={st.txUrl} label="transaction hash" className="-my-1" />
                  </p>
                ) : (
                  <div className={cn("mt-2 rounded-ctl border", loud ? (ending === "won" ? "border-good/30" : ending === "lost" ? "border-danger/30" : "border-line-strong") : "border-line")}>
                    <div className="flex flex-wrap items-center justify-between gap-x-4 py-1 pl-3 pr-1">
                      <span className="flex items-center gap-2">
                        <span className="t-micro text-faint">Tx</span>
                        <Hash value={st.tx} href={st.txUrl} label="transaction hash" />
                      </span>
                      <span className="t-small pr-2 text-faint">{st.events.length} events, one transaction</span>
                    </div>
                    <ul className="divide-y divide-line border-t border-line">
                      {st.events.map((e) => (
                        <li key={e.logIndex} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                          <span className="t-small text-muted">{say(e, c)}</span>
                          <span className="t-mono shrink-0 text-[12px] leading-5 text-faint">{e.event}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </li>
          );
        })}
        {next ? (
          <li className={ROW}>
            <div className="hidden pt-0.5 text-right md:block">
              <p className="t-small text-faint">Next</p>
            </div>
            <Rail first={false} last state="next" />
            <div className="min-w-0">
              <p className="t-small text-faint md:hidden">Next</p>
              <p className="t-body text-ink">{next}</p>
            </div>
          </li>
        ) : null}
      </ol>
    </section>
  );
}

/* ------------------------------------------------------------------ facts rail */

// `wide` spans both columns; `row` puts a short value (a hash) on the label's line.
function Fact({ label, children, wide, row }: { label: string; children: ReactNode; wide?: boolean; row?: boolean }) {
  return (
    <div className={cn("min-w-0 border-t border-line", row ? "col-span-2 flex items-center justify-between gap-4 py-2" : "py-4", wide && "col-span-2")}>
      <dt className="t-small text-faint">{label}</dt>
      <dd className={row ? "min-w-0" : "mt-1.5"}>{children}</dd>
    </div>
  );
}

/** One party in the rail: its identicon, its Agent ID name, its address, and a link to its credit page. */
function PartyFact({ p, empty = "Not given" }: { p?: Who | null; empty?: string }) {
  if (!p) return <span className="t-small text-faint">{empty}</span>;
  return (
    <div className="flex min-w-0 items-start gap-3">
      <Identicon address={p.address} size={36} className="mt-0.5 rounded-ctl" />
      <div className="min-w-0">
        <p className={cn("truncate text-[15px] font-medium leading-6", p.agentId ? "text-ink" : "text-faint")}>{p.agentId || "No Agent ID name"}</p>
        <div className="-ml-1 flex flex-wrap items-center gap-x-3">
          <Hash value={p.address} href={p.url} label="address" className="pl-1" />
          <a href={`/credit/?address=${p.address}`} className="t-small text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
            Credit
          </a>
        </div>
      </div>
    </div>
  );
}

function Facts({ c, now, reviewEnd, startBps }: { c: Ctx; now: number; reviewEnd: Date | null; startBps: number | null }) {
  const { job, ev } = c;
  const adv = "principal" in job.advance ? job.advance : null;
  const expenses = job.timeline.filter((e) => e.event === "ExpenseRecorded");
  const delivered = ev("DeliverySubmitted");
  const ended = job.status === "Accepted" ? "Settlement tx" : job.status === "Refunded" ? "Refund tx" : job.status === "Cancelled" ? "Cancel tx" : "Ended tx";
  // the deadline only governs a job until it is delivered; after that the review cutoff does
  const delivering = job.status === "Posted" || job.status === "Funded" || job.status === "InProgress";
  const clock = delivering ? deliverClock(job.deadline, now) : null;
  const reviewing = job.status === "Delivered" && !job.disputed;
  return (
    <aside aria-labelledby="facts-h">
      <Panel className="px-5 pb-2 pt-5 sm:px-6 sm:pt-6">
        <h2 id="facts-h" className="t-h3 pb-4 text-ink">
          Details
        </h2>
        <dl className="grid grid-cols-2 gap-x-4">
          <Fact wide label="Operator">
            <PartyFact p={job.operator} empty={job.posted ? (job.status === "Posted" ? "Not claimed yet" : "Never claimed") : undefined} />
          </Fact>
          <Fact wide label="Customer">
            <PartyFact p={job.customer} />
          </Fact>
          <Fact label="Operating budget">
            <Money a={job.budget} className="t-body" />
          </Fact>
          <Fact label="Expenses recorded">
            <span className="flex items-center gap-1">
              <Money a={job.expensesRecorded} className="t-body" />
              <Ext href={expenses.length ? expenses[expenses.length - 1].txUrl : null} label="Last recorded expense on BscScan" />
            </span>
            <span className="t-small block text-faint">{expenses.length === 1 ? "1 receipt" : `${expenses.length} receipts`}</span>
          </Fact>
          {adv && startBps !== null ? (
            <Fact wide label="Advance terms">
              <p className="t-body text-ink">Drawn at {pct(adv.rateBps)} of the price</p>
              <p className="t-small text-faint">
                {adv.rateBps > startBps
                  ? `${(adv.rateBps - startBps) / 100} points above the ${pct(startBps)} a new Agent ID starts on, earned on this operator's earlier credited jobs.`
                  : adv.rateBps < startBps
                    ? `${(startBps - adv.rateBps) / 100} points below the ${pct(startBps)} starting rate, after an earlier write-off.`
                    : `The ${pct(startBps)} starting rate: nothing earned before this job.`}{" "}
                {job.operator ? (
                  <a className={inline} href={`/credit/?address=${job.operator.address}`}>
                    The operator&apos;s credit
                  </a>
                ) : null}
              </p>
            </Fact>
          ) : null}
          {delivering ? (
            <Fact wide label="Time to deliver">
              <p className="t-body flex flex-wrap items-center gap-x-3 gap-y-1 text-ink">
                {clock ? (clock.passed ? "Past the deadline" : clock.left) : when(job.deadline)}
                {clock?.short && !clock.passed ? <Chip tone="danger">Short on time</Chip> : null}
              </p>
              <p className="t-small text-faint">
                {job.status === "Posted" && clock?.passed ? "Claims closed" : clock?.passed ? "Refund possible since" : "Refund possible from"} {when(job.deadline)}
              </p>
            </Fact>
          ) : reviewing ? (
            <Fact wide label="Review cutoff">
              <p className="t-body text-ink">{reviewEnd ? when(reviewEnd.toISOString()) : "3 days after delivery"}</p>
              {reviewEnd && now > 0 ? (
                <p className="t-small text-faint">{c.reviewOver ? "Disputes closed; the operator can finalize" : `${left(reviewEnd.toISOString(), now)} to dispute`}</p>
              ) : null}
            </Fact>
          ) : (
            <Fact wide label="Deadline">
              <p className="t-body text-ink">{when(job.deadline)}</p>
              {job.status === "Created" && now > 0 ? <p className="t-small text-faint">{left(job.deadline, now) === "Passed" ? "Passed before funding" : `${left(job.deadline, now)} to fund`}</p> : null}
            </Fact>
          )}
          <Fact row label="Terms hash">
            <Hash value={job.termsHash} label="terms hash" />
          </Fact>
          <Fact row label="Delivery hash">
            {job.deliveryHash ? <Hash value={job.deliveryHash} href={delivered?.txUrl} label="delivery hash" /> : <span className="t-small text-faint">Not delivered yet</span>}
          </Fact>
          <Fact row label="Created tx">
            <Hash value={job.createdTx} href={job.createdTxUrl} label="transaction hash" />
          </Fact>
          {job.endedTx ? (
            <Fact row label={ended}>
              <Hash value={job.endedTx} href={job.endedTxUrl} label="transaction hash" />
            </Fact>
          ) : null}
        </dl>
      </Panel>
    </aside>
  );
}

/* ------------------------------------------------------------------ lookup (no ID, a bad ID, an unknown ID) */

const NOT_AN_ID = "That is not a job ID. A job ID is 0x followed by 64 hex characters.";

function Lookup({ initial = "", problem = "", onOpen }: { initial?: string; problem?: string; onOpen: (id: string) => void }) {
  const [typed, setTyped] = useState(initial);
  const [error, setError] = useState(problem);
  return (
    <div className="grid md:grid-cols-12">
      <Panel className="p-5 md:col-span-8 md:p-6 lg:col-span-7">
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const v = typed.trim();
            if (!isJobId(v)) {
              setError(NOT_AN_ID);
              return;
            }
            setError("");
            onOpen(v);
          }}
        >
          <label htmlFor="job-id" className="t-small text-muted">
            0x job ID
          </label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input
              id="job-id"
              name="id"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="0x…"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby="job-id-help"
              className="t-mono h-11 w-full min-w-0 rounded-ctl border border-line-strong bg-bg px-3 text-ink placeholder:text-faint sm:h-10"
            />
            <ActionButton type="submit" variant="primary" className="h-11 sm:h-10">
              Open job
            </ActionButton>
          </div>
          <p id="job-id-help" role={error ? "alert" : undefined} className={cn("t-small mt-2", error ? "text-danger" : "text-faint")}>
            {error || "0x followed by 64 characters. Names are not looked up here."}
          </p>
        </form>
        <p className="t-small mt-6 border-t border-line pt-4 text-muted">
          No ID at hand?{" "}
          <a className={inline} href="/jobs/">
            Browse all jobs
          </a>
        </p>
      </Panel>
    </div>
  );
}

function IdKicker({ id }: { id: string }) {
  return (
    <span className="flex items-center gap-2">
      <span className="t-micro text-faint">Job</span>
      <span className="flex items-center gap-0.5">
        <span className="t-mono text-muted" title={id}>
          {short(id)}
        </span>
        <Copy text={id} label="Copy job ID" />
      </span>
    </span>
  );
}

/** The loading state, in the shape of the page: header, track strip, then the 8/4 grid. */
function Loading({ id }: { id: string | null }) {
  return (
    <>
      <PageHeader
        back={BACK}
        className="pb-0 md:pb-0"
        kicker={id ? <IdKicker id={id} /> : undefined}
        title={
          <>
            <span className="sr-only">Loading the job</span>
            <span aria-hidden className="skel inline-block h-11 w-44 align-middle" />
          </>
        }
      />
      <div aria-hidden>
        <div className="skel mt-4 h-6 w-72 max-w-full" />
        <div className="skel mt-8 h-7 w-full max-w-[640px] md:mt-10" />
        <div className="mt-10 flex gap-6 border-y border-line py-6 md:py-8">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="skel size-8 rounded-ctl" style={{ animationDelay: `${i * 120}ms` }} />
          ))}
        </div>
        <div className="mt-12 grid gap-12 lg:grid-cols-12 lg:gap-x-6">
          <div className="skel h-64 lg:col-span-8" />
          <div className="skel h-96 lg:col-span-4" />
        </div>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ the brief */

// What the job asks for, from its published terms file, hashed here against the terms hash on
// chain. A delivered job with a published file links to its report.
function BriefPanel({ job }: { job: JobDetail }) {
  const b = job.documents?.brief;
  const doc = useDocument(job.documents?.terms ? job.termsHash : null);
  if (!b) return null;
  return (
    <Panel as="section" className="p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="t-micro text-faint">The brief</h2>
        {job.documents?.delivery ? (
          <a href={`/report/?id=${job.jobId}`} className="t-small text-ink underline decoration-line-strong underline-offset-4 hover:decoration-ink">
            Read the delivered report
          </a>
        ) : null}
      </div>
      <p className="mt-3 font-display text-[24px] leading-[1.2] tracking-[-0.012em] text-ink">{b.title}</p>
      {b.deliverable ? <p className="t-body mt-2 text-muted">{b.deliverable}</p> : null}
      {b.acceptanceCriteria.length ? (
        <ul className="mt-4 space-y-1.5">
          {b.acceptanceCriteria.map((c, i) => (
            <li key={i} className="t-small flex gap-2 text-muted">
              <Check aria-hidden className="mt-1 size-3.5 shrink-0 text-faint" />
              <span>{c}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <HashCheck doc={doc} what="brief" className="mt-5 border-t border-line pt-4" />
    </Panel>
  );
}

/* ------------------------------------------------------------------ the page */

export function JobView() {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setId(readSubject("id", "job"));
    // the ID is only in the address bar: read after hydration, and again on back and forward
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  // a looked-up ID opens in place, with its own entry in the history
  const open = (next: string) => {
    window.history.pushState(null, "", `/job/?id=${next}`);
    setId(next);
  };
  const now = useNow(30000);
  const valid = id !== null && isJobId(id);
  // a job that can still change refreshes every 15 seconds; an ended one is read once
  const [every, setEvery] = useState<number | undefined>(undefined);
  const got = useApi<JobDetail>(valid ? `/api/jobs/${id}` : null, every);
  const want = got && got.state === "ok" && OPEN.has(got.data.status) ? 15000 : undefined;
  if (want !== every) setEvery(want);
  // the review period is a JobVault setting, needed while a delivery is in review; the starting
  // rate is a FloatPool setting, needed to say whether an advance drew on earned terms; a posted
  // job needs the pool's pause and smallest advance to say whether an advance is possible on it
  const inReview = !!got && got.state === "ok" && got.data.status === "Delivered" && !got.data.disputed;
  const hasAdvance = !!got && got.state === "ok" && "principal" in got.data.advance;
  const isPosted = !!got && got.state === "ok" && got.data.status === "Posted";
  const poolGot = useApi<Pool>(inReview || hasAdvance || isPosted ? "/api/pool" : null);

  if (id === null || (valid && (!got || got.state === "loading"))) return <Loading id={id} />;

  if (!id) {
    return (
      <>
        <PageHeader back={BACK} title="Look up a job" lead="Paste a job ID to see its steps, its settlement receipt and every event behind them." />
        <Lookup onOpen={open} />
      </>
    );
  }

  if (!valid) {
    return (
      <>
        <PageHeader back={BACK} title="That is not a job ID" lead="A job ID is 0x followed by 64 hex characters. Paste one, or pick a job from the list." />
        <Lookup key={id} initial={id} problem={NOT_AN_ID} onOpen={open} />
      </>
    );
  }

  if (got && got.state === "problem") {
    if (got.problem === "not_found") {
      return (
        <>
          <PageHeader back={BACK} kicker={<IdKicker id={id} />} title="No job under that ID" lead="The API has no job with this ID. It may not be indexed yet, or the ID has a typo." />
          <Lookup key={id} initial={id} onOpen={open} />
        </>
      );
    }
    return (
      <>
        <PageHeader back={BACK} kicker={<IdKicker id={id} />} title="Job details" />
        <Waiting problem={got.problem} message={got.message} what="the job's steps, its settlement receipt (the USDT transfers in on-chain order, pool first) and its event timeline, each linked to its transaction." />
      </>
    );
  }

  const job = (got as { state: "ok"; data: JobDetail }).data;
  const ev = (name: string) => job.timeline.find((e) => e.event === name);

  const pool = poolGot && poolGot.state === "ok" ? poolGot.data : null;
  // REVIEW_PERIOD is a constant in JobVault (3 days); use it until /api/pool answers.
  const secs = pool ? pool.jobVault.reviewPeriodSeconds : 3 * 86400;
  const startBps = pool ? pool.floatPool.perId.startingRateBps : null;
  // the review cutoff: JobVault's deliveredAt + REVIEW_PERIOD, the first second a dispute is refused
  const end = secs && job.deliveredAt ? new Date(Date.parse(job.deliveredAt) + secs * 1000) : null;
  const reviewEnd = end && !Number.isNaN(end.getTime()) ? end : null;
  const reviewOver = !!reviewEnd && now > 0 && reviewEnd.getTime() <= now;
  const c: Ctx = { job, op: job.operator ? nameOf(job.operator) : "whoever claims it", cust: nameOf(job.customer), ev, ruled: !!ev("DisputeResolved"), pool, reviewOver, now };
  const notice = noticeOf(c, reviewEnd, secs);

  return (
    <>
      <PageHeader
        back={BACK}
        className="pb-0 md:pb-0"
        kicker={<IdKicker id={job.jobId} />}
        title={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <span className="sr-only">Job for </span>
            <span className="inline-block" style={jobPriceMorph(job.jobId)}>
              <Money a={job.price} size="xl" />
            </span>
            <span className="sr-only">, </span>
            {job.status === "Accepted" ? (
              // the contract's state is Accepted; settlement happens in the same transaction
              <span className="inline-flex" title="The job's state on chain is Accepted: the delivery was accepted and the price was paid out in that transaction.">
                <Chip tone="good" className="tracking-normal">
                  Settled
                </Chip>
              </span>
            ) : (
              <StatusChip status={job.status} disputed={job.disputed} className="tracking-normal" />
            )}
          </span>
        }
      />
      <p className="t-body mt-4 flex flex-col gap-x-3 gap-y-1.5 text-muted sm:flex-row sm:flex-wrap sm:items-center">
        <span>
          Operator {job.operator ? <Name p={job.operator} /> : <span className="text-faint">{unclaimed(job)}</span>}
        </span>
        <span aria-hidden className="text-faint max-sm:hidden">
          ·
        </span>
        <span>
          Customer <Name p={job.customer} />
        </span>
      </p>

      <Outcome c={c} />

      <div className="mt-10 border-y border-line py-6 md:py-8">
        <Track nodes={trackOf(c)} />
      </div>

      <div className="mt-12 grid gap-12 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:gap-x-6">
        <div className="space-y-6 lg:col-span-8">
          {notice}
          <BriefPanel job={job} />
          {job.status === "Cancelled" ? null : <Receipt c={c} />}
        </div>
        <div className="order-last lg:sticky lg:top-24 lg:order-none lg:col-span-4 lg:col-start-9 lg:row-span-2 lg:row-start-1 lg:self-start">
          <Facts c={c} now={now} reviewEnd={reviewEnd} startBps={startBps} />
        </div>
        <div className="lg:col-span-8 lg:row-start-2">
          <Timeline c={c} />
        </div>
      </div>
    </>
  );
}
