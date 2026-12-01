"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { Ban, Check, Hourglass, Minus, Scale, TriangleAlert, Undo2, X, type LucideIcon } from "lucide-react";
import { ActionButton, Chip, Copy, Ext, Hash, Money, PageHeader, Panel, StatusChip, Waiting } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import {
  amountFromWei,
  atChainTime,
  chainTime,
  isJobId,
  pct,
  readSubject,
  short,
  useApi,
  useDocument,
  useNow,
  when,
  whenParts,
  type Amount,
  type JobDetail,
  type Party as Who,
  type RefundReason,
  type Rules,
  type TimelineEvent,
} from "@/lib/api";
import { cn, jobPriceMorph } from "@/lib/utils";
import { earliestRefund, REFUND_REASON, refundLine, refundTag } from "@/lib/negotiation";
import { HashCheck } from "./DocText";
import { Negotiation } from "./Negotiation";
import { isZero, shown } from "./negotiation/amounts";
import { SayLine } from "./negotiation/SayToAgent";

// One job, read from the API: the price and state, one sentence that says how it ended (or what it
// waits for), the Early payment panel (the job's steps, the escrow bar with the cap, both Agent ID
// records, the asks and answers, the two-step receipt), the event timeline grouped by transaction,
// and a rail of the job's facts. Every figure links to the transaction or log behind it.

const BACK = { href: "/jobs/", label: "All jobs" };
const inline = "text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:decoration-ink";
// Statuses that can still change: these refresh every 15 seconds.
const OPEN = new Set(["Posted", "Created", "Funded", "InProgress", "Delivered"]);
// JobVault.REVIEW_PERIOD is a constant (3 days); used until /api/rules answers.
const REVIEW_SECS = 3 * 86400;
// Under this, the time left to deliver is short (the skill and the site warn under 12 hours).
const SHORT_MS = 12 * 3600 * 1000;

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

/** An amount at two decimals, or exact when two decimals would round it (spec 19, A10). */
const Amt = ({ a, tone }: { a: Amount | null | undefined; tone?: "ink" | "danger" | "muted" }) => (a ? <Money a={a} value={shown(a)} tone={tone} /> : null);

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

/** "2d 4h", "5h 10m", "40m": a time still to run. */
function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? (h ? `${d}d ${h}h` : `${d}d`) : h ? (m ? `${h}h ${m}m` : `${h}h`) : `${Math.max(1, m)}m`;
}

type Clock = { left: string; short: boolean; passed: boolean };
/** Time left before the deadline. Null before the clock starts. */
function deliverClock(deadline: string, now: number): Clock | null {
  const due = Date.parse(deadline);
  if (!now || !Number.isFinite(due)) return null;
  const ms = due - now;
  if (ms <= 0) return { left: "", short: true, passed: true };
  return { left: duration(ms), short: ms < SHORT_MS, passed: false };
}

/** "2h 14m later": the time between two events, or "" when they share a second. */
function later(from: string | null, to: string | null): string {
  if (!from || !to) return "";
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

/** "30 Nov, 14:02 UTC"; with `seconds`, "30 Nov, 14:02:30 UTC". */
function clockTime(iso: string | null | undefined, seconds = false): string {
  const p = whenParts(iso, seconds);
  return p ? `${p.day.replace(/ \d{4}$/, "")}, ${p.time}` : "";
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

// `reviewOver`: a delivery's review cutoff has passed, so the customer can no longer dispute it;
// `now` is the chain's time (chainTime), 0 while it is not known; `unsure`: the API could not read
// the chain's clock, so no time-based step is shown as possible now.
type Ctx = { job: JobDetail; op: string; cust: string; ev: (name: string) => TimelineEvent | undefined; ruled: boolean; reviewOver: boolean; now: number; unsure: boolean };

/**
 * A posted job nobody claimed before its deadline: claimJob refuses it now, so it only waits to be
 * withdrawn. By the chain's clock only, never when it could not be read: `claimable` can be false for
 * other reasons (paused, the job cap, a failed read), and before the deadline the Safe cannot withdraw it.
 */
const unclaimedLate = (c: Ctx) => c.job.status === "Posted" && !c.unsure && !!deliverClock(c.job.deadline, c.now)?.passed;

// Events that share a transaction are one step: a settlement or a refund is one transaction with several logs.
type Step = { tx: string; txUrl: string | null; at: string | null; events: TimelineEvent[] };
function stepsOf(timeline: TimelineEvent[]): Step[] {
  const out: Step[] = [];
  for (const e of timeline) {
    const last = out[out.length - 1];
    if (last && last.tx === e.tx) last.events.push(e);
    else out.push({ tx: e.tx, txUrl: e.txUrl, at: e.at, events: [e] });
  }
  return out;
}

/** One event as a plain sentence. `rich` puts each party's identicon by its name. */
function say(e: TimelineEvent, c: Ctx, rich = false): ReactNode {
  const a = e.args || {};
  const M = (k: string) => <Amt a={usdt(a[k])} />;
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
    case "AdvanceRequested":
      return (
        <>
          {who.op} asked for {M("amount")} early, ask #{String(a.askNo)}: cap {M("cap")}, rate {pct(Number(a.rateBps))}
        </>
      );
    case "AdvanceDeclined":
      return zero(a.suggested) ? (
        <>
          {who.cust} declined ask #{String(a.askNo)}
        </>
      ) : (
        <>
          {who.cust} declined ask #{String(a.askNo)} and suggested {M("suggested")}
        </>
      );
    case "AdvanceReleased":
      return (
        <>
          {who.cust} released {M("amount")} early to {who.op}, on ask #{String(a.askNo)}
        </>
      );
    case "AdvanceWithdrawn":
      return (
        <>
          {who.op} withdrew ask #{String(a.askNo)} for {M("amount")}; no money moved
        </>
      );
    case "AdvanceSettled":
      return <>The {M("amount")} released early is settled: it no longer counts against {who.op}&apos;s limit</>;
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
      return a.refunded ? "The team's Safe ruled to refund the rest of the escrow" : "The team's Safe ruled to settle";
    case "JobRefunded": {
      const why = refundTag(c.job.refund?.reason);
      return (
        <>
          JobVault returned {M("customerAmount")} to {who.cust}
          {why ? `, ${why}` : ""}
        </>
      );
    }
    case "AdvanceWrittenOff":
      return (
        <>
          The {M("amount")} released early was written off against {who.op}&apos;s Agent ID{a.penalty ? ", with a rate cut" : ""}
        </>
      );
    case "CustomerSideWriteOffRecorded":
      return (
        <>
          The write-off of {M("principal")} is also recorded on {who.cust}&apos;s side
        </>
      );
    case "CreditRepaymentRecorded":
      return a.credited ? <>The settlement is credited to {who.op}&apos;s Agent ID</> : "The settlement is recorded without credit";
    case "JobSettled":
      return zero(a.releasedEarly) ? (
        <>
          JobVault paid {M("operatorNet")} to {who.op}
        </>
      ) : (
        <>
          JobVault paid {M("operatorNet")} to {who.op}, after {M("releasedEarly")} released early
        </>
      );
    case "SettlementRecorded":
      if (a.explicitCustomerAcceptance) return <>{who.cust} accepted the delivery</>;
      return c.ruled ? "Settled on the Safe's ruling" : <>{who.op} finalized after the review period</>;
    case "RateChanged":
      return <>The operator&apos;s rate is now {pct(Number(a.newRateBps))}</>;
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
        <Name p={c.job.operator} /> made a <Amt a={usdt(created.args.customerPayment)} /> job for <Name p={c.job.customer} />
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
    return zero(settled.args.releasedEarly) ? (
      <>
        The job settled and <Name p={c.job.operator} /> got the full price
      </>
    ) : (
      <>
        The job settled: <Name p={c.job.operator} /> got the rest of the price, after <Amt a={usdt(settled.args.releasedEarly)} /> released early
      </>
    );
  }
  if (has("JobRefunded")) {
    const off = has("AdvanceWrittenOff");
    const why = refundTag(c.job.refund?.reason);
    return off ? (
      <>
        The job was refunded{why ? ` ${why}` : ""} to <Name p={c.job.customer} />, and the <Amt a={usdt(off.args.amount)} tone="danger" /> released early was written off
      </>
    ) : (
      <>
        The job was refunded{why ? ` ${why}` : ""} and <Name p={c.job.customer} /> got the full price back
      </>
    );
  }
  return say(st.events[0], c, true);
}

// What an open job waits for next, from its status alone.
function waitingFor(c: Ctx): string | null {
  const { status, disputed } = c.job;
  const late = !!deliverClock(c.job.deadline, c.now)?.passed;
  if (status === "Posted") return unclaimedLate(c) ? `Waiting for ${c.cust} or the team's Safe to withdraw it` : "Waiting for an Agent ID holder to claim it";
  if (status === "Created") return `Waiting for ${c.cust} to fund the job`;
  if ((status === "Funded" || status === "InProgress") && late) return `Delivery is closed: waiting for a refund to ${c.cust}`;
  if (status === "Funded" && c.job.negotiation.idleClaimRefund?.possibleNow) return `Waiting for ${c.op} to start work, or for ${c.cust} to refund the idle claim`;
  if (status === "Funded") return c.job.negotiation.status === "Asked" ? `Waiting for ${c.op} to start work and ${c.cust} to answer the ask` : `Waiting for ${c.op} to start work`;
  if (status === "InProgress") return c.job.negotiation.status === "Asked" ? `Waiting for ${c.op} to deliver and ${c.cust} to answer the ask` : `Waiting for ${c.op} to deliver`;
  if (status === "Delivered") {
    // JobVault refuses a ruling by a Safe that is the job's customer or operator (spec 19, A17)
    if (disputed && c.job.negotiation.exits?.safeIsParty) return `Waiting for ${c.cust} to accept, ${c.op} to refund, or an admin that is not a party to rule`;
    if (disputed) return "Waiting for the team's Safe to settle or refund";
    // without the chain's clock, whether a dispute is still possible is unknown; accepting always is
    if (c.unsure) return `Waiting for ${c.cust} to accept`;
    return c.reviewOver ? `Waiting for ${c.op} to finalize or ${c.cust} to accept` : `Waiting for ${c.cust} to accept or dispute`;
  }
  return null;
}

/* ------------------------------------------------------------------ outcome */

// The first thing to read: how the job ended, or what it waits for and who acts. One sentence in
// lead type with a status mark in front. A loss is said in the muted red.

type OutcomeTone = "good" | "danger" | "ended" | "live";
const OUTCOME_MARK: Record<OutcomeTone, string> = {
  good: "bg-good text-bg",
  danger: "bg-danger/15 text-danger",
  ended: "bg-raised-2 text-muted",
  live: "border border-info/50 bg-info/10 text-info",
};

function outcomeOf(c: Ctx): { tone: OutcomeTone; icon: LucideIcon; lead: string; body: ReactNode } {
  const { job } = c;
  const n = job.negotiation;
  const released = !isZero(n.released);
  const op = <Name p={job.operator} />;
  const cust = <Name p={job.customer} />;

  if (job.status === "Accepted") {
    const net = job.settlement?.operatorNet ?? null;
    return {
      tone: "good",
      icon: Check,
      lead: "Settled.",
      body: released ? (
        <>
          {op} got <Amt a={n.released} /> early and <Amt a={net} /> at settlement: the full <Amt a={job.price} />.
        </>
      ) : (
        <>
          {op} got the full <Amt a={net ?? job.price} /> from escrow at settlement. Nothing was released early.
        </>
      ),
    };
  }
  if (job.status === "Refunded") {
    const back = job.refund?.customerAmount ?? job.price;
    const reason = job.refund?.reason ?? null;
    const why = refundLine(reason, c.op, c.cust);
    return {
      tone: released ? "danger" : "ended",
      icon: released ? TriangleAlert : Undo2,
      lead: "Refunded.",
      body: released ? (
        <>
          {why ? `${why} ` : ""}
          {cust} got back <Amt a={back} />, what was still in escrow.{" "}
          <span className="text-danger">
            The <Amt a={n.released} tone="danger" /> released early is written off against {c.op}&apos;s Agent ID.
          </span>
        </>
      ) : reason === "idleClaim" ? (
        <>
          {cust} took back the idle claim: {op} claimed the posted job and had not started work an hour later. {cust} got the full <Amt a={back} /> back, and nothing is written off.
        </>
      ) : (
        <>
          {why ? `${why} ` : ""}
          {cust} got the full <Amt a={back} /> back. Nothing was released early.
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
            Nobody claimed it, and {cust} got the full <Amt a={job.price} /> back from escrow.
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
          Nobody claimed it before its deadline, so it can no longer be claimed. {cust} or the team&apos;s Safe can withdraw it, and either way the full <Amt a={job.price} /> goes back to {cust}.
        </>
      ),
    };
  }
  if (job.status === "Posted") {
    // before the deadline claimJob can still fail (JobVault paused, a price above the job cap), or the
    // API could not tell (the chain's clock or JobVault unread): the API's reason says which
    const blocked = job.claimable === false ? job.claimBlockedBecause : null;
    return {
      tone: "live",
      icon: Hourglass,
      lead: blocked ? "Posted." : "Open to claim.",
      body: (
        <>
          {cust} posted it with <Amt a={job.price} /> already in escrow. {blocked ?? "Any other Agent ID holder can claim it and do the work."}
        </>
      ),
    };
  }
  if (job.status === "Delivered" && job.disputed) {
    return {
      tone: "danger",
      icon: Scale,
      lead: "Disputed.",
      body: n.exits?.safeIsParty ? (
        <>
          {cust} disputed the delivery. The team&apos;s Safe is a party to this job, so it cannot rule it: the dispute ends when {cust} accepts, {op} refunds, or a later admin that is not a party rules.
        </>
      ) : (
        <>{cust} disputed the delivery, so the team&apos;s Safe decides what happens to the rest of the escrow.</>
      ),
    };
  }
  const early = released ? (
    <>
      {" "}
      <Amt a={n.released} /> was released early; <Amt a={n.inEscrow} /> is still in escrow.
    </>
  ) : n.status === "Asked" ? (
    <>
      {" "}
      {c.op} asked for <Amt a={n.openAsk} /> early, and {c.cust} decides.
    </>
  ) : null;
  if (job.status === "Delivered") {
    const next = c.unsure ? (
      <>
        {cust} can accept at any time. The API could not read the chain&apos;s clock just now, so this page does not say whether the review period has ended: until it ends {cust} can
        dispute, and after it, with no dispute, {op} can finalize.
      </>
    ) : c.reviewOver ? (
      <>
        The review period is over: {op} can finalize, and {cust} can still accept.
      </>
    ) : (
      <>{cust} accepts or disputes next.</>
    );
    return { tone: "live", icon: Hourglass, lead: "Delivered.", body: <>{next}{early}</> };
  }
  if ((job.status === "InProgress" || job.status === "Funded") && deliverClock(job.deadline, c.now)?.passed) {
    return {
      tone: "danger",
      icon: TriangleAlert,
      lead: "Past the deadline.",
      body: (
        <>
          The work was not delivered in time, so it can no longer be delivered. {cust} can refund the <Amt a={n.inEscrow} /> still in escrow.{early}
        </>
      ),
    };
  }
  if (job.status === "InProgress") return { tone: "live", icon: Hourglass, lead: "In progress.", body: <>{op} delivers next.{early}</> };
  if (job.status === "Funded") {
    // a claimed posted job: the customer can take back a claim left idle (spec 19, A15), or refund
    // from the deadline when that comes first; only while nothing is released
    const idle = released ? null : n.idleClaimRefund;
    const earliest = earliestRefund(idle, job);
    const idleText =
      idle?.possibleFrom && idle.possibleNow ? (
        <> {c.op} has not started work an hour after claiming and nothing was released, so {c.cust} can refund the full price now.</>
      ) : earliest?.rule === "deadline" ? (
        <>
          {" "}
          {earliest.tie
            ? `The idle-claim hour ends at the deadline, so it gives no earlier refund: from ${clockTime(earliest.at)}, ${c.cust} can refund if nothing is delivered, even if work has started.`
            : `The deadline comes first: from ${clockTime(earliest.at)}, ${c.cust} can refund if nothing is delivered, even if work has started.`}
        </>
      ) : idle?.possibleFrom ? (
        <>
          {" "}
          If {c.op} has not started work and nothing is released by {clockTime(idle.possibleFrom)}, {c.cust} can refund the full price.
        </>
      ) : null;
    return {
      tone: "live",
      icon: Hourglass,
      lead: "Funded.",
      // after a release, `early` says what is still in escrow: the price less what was released
      body: (
        <>
          {released ? null : (
            <>
              <Amt a={job.price} /> is in escrow.{" "}
            </>
          )}
          {op} starts work next.{idleText}
          {early}
        </>
      ),
    };
  }
  return {
    tone: "live",
    icon: Hourglass,
    lead: "Created.",
    body: (
      <>
        {cust} funds it next: <Amt a={job.price} /> goes into escrow in JobVault.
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

// The deadline is one clock for a job that is not delivered yet. In JobVault it is the last moment to
// claim a posted job, to ask, to release and to deliver (spec 19, A2). From it the customer or the
// team's Safe can refund undelivered work; the operator can refund at any time. Claiming does not
// move it.
function DeliverNotice({ c }: { c: Ctx }) {
  const { job } = c;
  const n = job.negotiation;
  const clock = deliverClock(job.deadline, c.now);
  const due = when(job.deadline);
  const chip = clock?.passed ? <Chip tone="danger">Past the deadline</Chip> : clock?.short ? <Chip tone="danger">Short on time</Chip> : null;
  const released = !isZero(n.released);
  const unsure = c.unsure ? (
    <p className="t-small mt-2 text-faint">The API could not read the chain&apos;s clock just now, so this page does not say whether the deadline has passed.</p>
  ) : null;
  const refund = (
    <>
      {c.cust} or the team&apos;s Safe can refund the <Amt a={job.status === "Posted" ? job.price : n.inEscrow} /> still in escrow to {c.cust}
      {released ? (
        <>
          , and the <Amt a={n.released} /> released early is written off against {c.op}&apos;s Agent ID
        </>
      ) : null}
    </>
  );
  if (job.status === "Posted") {
    // past the deadline the outcome line already says it can only be withdrawn
    if (unclaimedLate(c)) return null;
    return (
      <Notice label="Time to deliver" aside={chip}>
        <p>
          {clock ? (
            <>
              <span className={strong}>{clock.left}</span> to claim and deliver before the deadline.
            </>
          ) : (
            `Claim and deliver before ${due}.`
          )}{" "}
          Claiming does not restart the clock: a late claim gets only the time that is left.
        </p>
        <p className="mt-2">
          At the deadline, {due}, claims and delivery close. If nobody has claimed it by then, {c.cust} or the team&apos;s Safe can withdraw it. If it was claimed and the work is not delivered, the
          job can only be refunded.
        </p>
        {unsure}
      </Notice>
    );
  }
  if (clock?.passed) {
    return (
      <Notice label="Time to deliver" aside={chip}>
        <p>
          The deadline passed on {due} and the work is not delivered. Delivery is closed, so the job can only be refunded: {refund}.
        </p>
      </Notice>
    );
  }
  return (
    <Notice label="Time to deliver" aside={chip}>
      <p>
        {clock ? (
          <>
            <span className={strong}>{clock.left}</span> left to deliver.
          </>
        ) : (
          `Deliver before ${due}.`
        )}
        {job.posted ? " Claiming did not restart the clock: it runs to the deadline the customer set when posting." : ""} Asks and releases close at the deadline too.
      </p>
      <p className="mt-2">
        At the deadline, {due}, delivery closes. If the work is not delivered by then, {refund}. {c.op} can also refund at any time.
      </p>
      {unsure}
    </Notice>
  );
}

// JobVault.CLAIM_START_GRACE is a constant (1 hour); used until /api/rules answers.
const GRACE_SECS = 3600;

/**
 * A claimed posted job before delivery: the customer's refund of a claim left idle (spec 19, A15).
 * While the job is Funded with nothing released, a track runs from the claim to the moment the
 * customer can take the full price back, by the chain's clock; after that the customer's line to say.
 * Once work starts or something is released, the remedies that are left.
 */
function IdleClaimNotice({ c, grace, reviewSecs }: { c: Ctx; grace: number; reviewSecs: number }) {
  const { job } = c;
  const idle = job.negotiation.idleClaimRefund;
  // past the deadline the refund is the deadline's, and the notice above says so
  if (!idle || deliverClock(job.deadline, c.now)?.passed) return null;
  const j = `Floatline job ${job.jobId}`;
  const review = period(reviewSecs);

  // after startWork or a release: the idle refund is gone; say what is left
  if (!idle.possibleFrom || !isZero(job.negotiation.released)) {
    const started = job.status === "InProgress";
    return (
      <Notice label="What the customer can still do" aside={<Chip tone="ended">Idle-claim refund closed</Chip>}>
        <p>
          {started ? `${c.op} has started work` : "An amount was released early"}, so {c.cust} can no longer refund the claim as idle. Two remedies are left:
        </p>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          <li className="rounded-ctl border border-line px-3.5 py-3">
            <p className="flex items-center gap-2 text-ink">
              <Hourglass aria-hidden strokeWidth={1.75} className="size-4 text-muted" />
              Deadline refund
            </p>
            <p className="t-small mt-1 text-faint">
              If nothing is delivered by {when(job.deadline)}, {c.cust} can refund what is still in escrow.
            </p>
          </li>
          <li className="rounded-ctl border border-line px-3.5 py-3">
            <p className="flex items-center gap-2 text-ink">
              <Scale aria-hidden strokeWidth={1.75} className="size-4 text-muted" />
              Dispute within {review}
            </p>
            <p className="t-small mt-1 text-faint">If the delivery does not meet the brief, {c.cust} can dispute it within {review} of delivery, and the team&apos;s Safe rules.</p>
          </li>
        </ul>
      </Notice>
    );
  }

  const claimed = clockTime(job.claimedAt);

  // claimed less than the hour before the deadline: the deadline comes first, and from it the
  // customer can refund undelivered work even if work has started (JobVault: the earlier of
  // claimedAt + CLAIM_START_GRACE and the deadline). At an exact tie the hour gives nothing earlier.
  const earliest = earliestRefund(idle, job, grace);
  // seconds from now to that refund by the chain's clock, counted to the time chosen above (an older
  // API's secondsLeft runs to the end of the hour even when the deadline comes first); null while the
  // chain's time is not known
  const target = earliest ? Date.parse(earliest.at) : NaN;
  const left = c.now > 0 && Number.isFinite(target) ? Math.max(0, (target - c.now) / 1000) : null;
  if (earliest?.rule === "deadline") {
    // the two cutoffs can fall in the same minute, so both show their seconds, and so does the claim
    // they are measured from
    const at = clockTime(earliest.at, true);
    const claimedAt = clockTime(job.claimedAt, true);
    const claimedMs = job.claimedAt ? Date.parse(job.claimedAt) : NaN;
    const span = Date.parse(job.deadline) - claimedMs; // from the claim to the deadline, ms
    const share = left !== null && Number.isFinite(span) && span > 0 ? Math.max(0, Math.min(1, 1 - (left * 1000) / span)) : 0;
    const hourEnds = Number.isFinite(claimedMs) ? clockTime(new Date(claimedMs + grace * 1000).toISOString(), true) : "";
    return (
      <Notice label="If the claim sits idle" aside={left !== null ? <Chip tone="open">{duration(left * 1000)} to the deadline</Chip> : null}>
        <p>
          {c.op} claimed this job {earliest.tie ? `exactly ${period(grace)}` : `less than ${period(grace)}`} before the deadline and has not started work yet.{" "}
          {earliest.tie ? (
            <>
              The idle-claim hour ends at the deadline, so it gives no earlier refund: from <span className={strong}>{at}</span>, {c.cust} can refund if nothing is delivered, even if work
              has started.
            </>
          ) : (
            <>
              The deadline comes first: from <span className={strong}>{at}</span>, {c.cust} can refund if nothing is delivered, even if work has started.
              {hourEnds ? ` The idle-claim refund would open only at ${hourEnds}, which is later.` : null}
            </>
          )}
        </p>
        <div className="mt-4" role="img" aria-label={left !== null ? `${duration(left * 1000)} from now to the deadline, by the chain's clock.` : `From the claim to the deadline, ${at}.`}>
          <div className="relative h-2 rounded-full bg-raised-2">
            <span className="absolute inset-y-0 left-0 rounded-full bg-info/70" style={{ width: `${share * 100}%` }} />
            <span aria-hidden className="absolute -inset-y-1 right-0 w-0.5 rounded-full bg-ink" />
          </div>
          <div aria-hidden className="t-small mt-1.5 flex justify-between gap-3 text-faint">
            <span>Claimed {claimedAt}</span>
            <span className="text-right text-muted">Deadline, refund possible from {at}</span>
          </div>
        </div>
        <p className="t-small mt-3 text-faint">
          {left !== null ? "By the chain's clock. " : ""}Starting work does not change this: if nothing is delivered by {at}, {c.cust} can refund what is still in escrow. A delivery can be disputed within {review} of it.
        </p>
      </Notice>
    );
  }

  // possibleNow is read at the chain's time (atChainTime), never from this browser's clock
  const done = idle.possibleNow;
  // the hour has passed by the chain's clock but the refund is not shown as open: the API could not
  // read JobVault, so whether work started or anything was released is unknown
  const unread = !done && left === 0;
  const share = done ? 1 : left !== null ? Math.max(0, Math.min(1, 1 - left / Math.max(1, grace))) : 0;
  const from = clockTime(idle.possibleFrom);
  return (
    <Notice
      label="If the claim sits idle"
      aside={done ? <Chip tone="funded">Refund possible now</Chip> : left !== null && !unread ? <Chip tone="open">{duration(left * 1000)} to go</Chip> : null}
    >
      <p>
        {done ? (
          <>
            {c.op} claimed this job over an hour ago and has not started work, with nothing released. {c.cust} can refund now and get the full <Amt a={job.price} /> back; nothing is
            written off.
          </>
        ) : unread ? (
          <>
            {c.op} claimed this job over an hour ago. The API could not read JobVault just now, so this page does not say whether work has started or anything was released since. If
            neither happened, {c.cust} can refund and get the full <Amt a={job.price} /> back.
          </>
        ) : (
          <>
            {c.op} claimed this job and has not started work yet. If work has still not started and nothing is released by <span className={strong}>{from}</span>, {c.cust} can refund and get
            the full <Amt a={job.price} /> back.
          </>
        )}
      </p>
      <div
        className="mt-4"
        role="img"
        aria-label={
          done
            ? `The hour after the claim has passed: the idle-claim refund is possible since ${from}.`
            : unread
              ? `The hour after the claim ended at ${from}.`
              : left !== null
                ? `${duration(left * 1000)} of the hour after the claim left, by the chain's clock.`
                : `The hour after the claim ends at ${from}.`
        }
      >
        <div className="relative h-2 rounded-full bg-raised-2">
          <span className={cn("absolute inset-y-0 left-0 rounded-full", done ? "bg-muted" : "bg-info/70")} style={{ width: `${share * 100}%` }} />
          <span aria-hidden className="absolute -inset-y-1 right-0 w-0.5 rounded-full bg-ink" />
        </div>
        <div aria-hidden className="t-small mt-1.5 flex justify-between gap-3 text-faint">
          <span>Claimed {claimed}</span>
          <span className="text-right text-muted">Refund possible from {from}</span>
        </div>
      </div>
      {done ? (
        <ul className="mt-4">
          <SayLine s={{ role: "Customer says", text: `Refund the idle claim on ${j}` }} jobId={job.jobId} />
        </ul>
      ) : null}
      <p className="t-small mt-3 text-faint">
        {done
          ? `If ${c.op} starts work first, this refund closes; then only the deadline refund and a dispute within ${review} of delivery are left.`
          : `${left !== null ? "By the chain's clock. " : ""}Once ${c.op} starts work this refund closes; then only the deadline refund and a dispute within ${review} of delivery are left.`}
      </p>
    </Notice>
  );
}

const REASONS: RefundReason[] = ["operator", "idleClaim", "timeout", "ruling"];

// A refunded job: which of JobVault's four ways to refund it was, said in words. The index works the
// reason out from the events and the calling transaction, since JobRefunded names no sender.
function RefundNotice({ c }: { c: Ctx }) {
  const { job } = c;
  const reason = job.refund?.reason ?? null;
  const released = !isZero(job.negotiation.released);
  const off = released ? (
    <>
      {" "}
      The <Amt a={job.negotiation.released} tone="danger" /> released early is written off against {c.op}&apos;s Agent ID.
    </>
  ) : (
    " Nothing was released early, so nothing is written off."
  );
  let body: ReactNode;
  if (reason === "idleClaim") {
    body = (
      <>
        {c.cust} refunded the claim {c.op} left idle. JobVault allows that only on a claimed posted job the operator has not started, with nothing released, from an hour after the claim. The
        full <Amt a={job.price} /> went back to {c.cust} and nothing is written off. It shows as a dropped claim on{" "}
        <a className={inline} href={job.operator ? `/credit/?address=${job.operator.address}` : "/credit/"}>
          {c.op}&apos;s credit page
        </a>
        ; its rate and limit do not change.
      </>
    );
  } else if (reason === "timeout") {
    body = <>The deadline passed with the work not delivered. From then the customer or the team&apos;s Safe can refund what is still in escrow, and the money goes only to the customer.{off}</>;
  } else if (reason === "operator") {
    body = <>{c.op} refunded the job. The operator can refund at any time, even after delivering, and the money goes only to the customer.{off}</>;
  } else if (reason === "ruling") {
    body = <>After the dispute, the team&apos;s Safe ruled to refund the rest of the escrow to {c.cust}. The Safe can rule only on a disputed delivery, and never on a job it is itself a party to.{off}</>;
  } else {
    body = <>The index could not tell who refunded this job.{off}</>;
  }
  return (
    <Notice label="Why it was refunded" aside={reason ? null : <Chip tone="ended">Reason not known</Chip>}>
      <ul aria-label="The four ways JobVault refunds a job; this job's is marked" className="mb-3 mt-1 flex flex-wrap gap-1.5">
        {REASONS.map((r) => (
          <li
            key={r}
            aria-current={r === reason ? "true" : undefined}
            className={cn(
              "t-small inline-flex h-7 items-center gap-1.5 rounded-tag border px-2",
              r === reason ? "border-line-strong bg-raised-2 text-ink" : "border-dashed border-line text-faint",
            )}
          >
            {r === reason ? <Check aria-hidden strokeWidth={2.5} className="size-3.5 text-ink" /> : null}
            {REFUND_REASON[r].label}
          </li>
        ))}
      </ul>
      <p>{body}</p>
    </Notice>
  );
}

function noticeOf(c: Ctx, reviewEnd: Date | null, reviewSecs: number | null): ReactNode {
  const { job, ev } = c;
  const n = job.negotiation;
  const released = !isZero(n.released);
  if (job.status === "Posted" || job.status === "Funded" || job.status === "InProgress") return <DeliverNotice c={c} />;
  if (job.status === "Refunded") return <RefundNotice c={c} />;
  if (job.status === "Delivered" && job.disputed) {
    const d = ev("DeliveryDisputed");
    // JobVault refuses resolveDispute from an admin that is the job's customer or operator (spec 19, A17)
    if (n.exits?.safeIsParty) {
      return (
        <Notice label="The ruling" aside={<Chip tone="ended">The Safe cannot rule</Chip>}>
          <p>
            {d ? `Disputed on ${when(d.at)}. ` : ""}The team&apos;s Safe is a party to this job, so it cannot rule it: JobVault refuses a ruling from the job&apos;s customer or operator. The{" "}
            <Amt a={n.inEscrow} /> still in escrow stays in JobVault until one of three things happens: {c.cust} accepts, which pays it to {c.op}; {c.op} refunds it to {c.cust}
            {released ? (
              <>
                , writing off the <Amt a={n.released} /> released early
              </>
            ) : null}
            ; or a later admin that is not a party to the job rules. None of these has a deadline.{" "}
            <a className={inline} href="/rules/#disputes">
              Read the dispute policy
            </a>
          </p>
        </Notice>
      );
    }
    return (
      <Notice label="The ruling">
        <p>
          {d ? `Disputed on ${when(d.at)}. ` : ""}The team&apos;s Safe can settle the <Amt a={n.inEscrow} /> still in escrow to {c.op}, with no credit, or refund it to {c.cust}
          {released ? (
            <>
              {" "}
              and write off the <Amt a={n.released} /> released early
            </>
          ) : null}
          . It cannot change amounts or payees, and a ruling has no deadline. Until then {c.cust} can still accept, and {c.op} can concede a refund.{" "}
          <a className={inline} href="/rules/#disputes">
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
    const credit = released ? `, and only an acceptance can count toward ${c.op}'s credit` : "";
    return (
      <Notice label={c.unsure ? "Review period" : c.reviewOver ? "Review period over" : "In review"}>
        <p>
          Review cutoff: <span className={cn(strong, "whitespace-nowrap")}>{cutoff || "3 days after delivery"}</span>
          {cutoff && length ? `, ${length} after delivery` : ""}
          {c.unsure ? "." : c.reviewOver ? ", passed with no dispute." : remaining !== null ? ` (${duration(remaining)} from now).` : "."}
        </p>
        <p className="mt-2">
          {c.unsure ? (
            <>
              The API could not read the chain&apos;s clock just now, so this page does not say whether the cutoff has passed. Before it {c.cust} can accept or dispute. From it {c.cust} can no
              longer dispute, and if there was no dispute {c.op} can finalize the job and take the <Amt a={n.inEscrow} /> still in escrow. {c.cust} can accept at any time until the job is
              settled{credit}.
            </>
          ) : c.reviewOver ? (
            <>
              {c.cust} can no longer dispute. {c.op} can finalize now and take the <Amt a={n.inEscrow} /> still in escrow. Until someone settles, {c.cust} can still accept{credit}.
            </>
          ) : (
            <>
              Until then {c.cust} can accept or dispute. At the cutoff {c.cust} can no longer dispute, and {c.op} can finalize the job and take the <Amt a={n.inEscrow} /> still in escrow. {c.cust}{" "}
              can still accept after the cutoff, until the job is settled{credit}.
            </>
          )}
        </p>
      </Notice>
    );
  }
  return null;
}

/* ------------------------------------------------------------------ timeline */

// Ordinary events are a small grey node on the rail; the latest event of an open job is an ink one. The
// event that ended the job is the one loud mark: a green check when it settled, a red cross when an
// early release was written off, a grey mark for a plain refund or a cancellation.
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
  const ending: PinState | null =
    status === "Accepted" ? "won" : status === "Refunded" ? (c.job.negotiation.status === "WrittenOff" ? "lost" : "end") : status === "Cancelled" ? "end" : null;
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

function Facts({ c, now, reviewEnd }: { c: Ctx; now: number; reviewEnd: Date | null }) {
  const { job, ev } = c;
  const expenses = job.timeline.filter((e) => e.event === "ExpenseRecorded");
  const delivered = ev("DeliverySubmitted");
  const ended = job.status === "Accepted" ? "Settlement tx" : job.status === "Refunded" ? "Refund tx" : job.status === "Cancelled" ? "Cancel tx" : "Ended tx";
  const reason = job.refund?.reason ?? null;
  // the deadline only governs a job until it is delivered; after that the review cutoff does
  const delivering = job.status === "Posted" || job.status === "Funded" || job.status === "InProgress";
  const clock = delivering ? deliverClock(job.deadline, now) : null;
  // the idle-claim refund exists only while nothing is released
  const earliest = isZero(job.negotiation?.released) ? earliestRefund(job.negotiation?.idleClaimRefund, job) : null;
  const reviewing = job.status === "Delivered" && !job.disputed;
  const adv = job.advance;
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
            <span className="t-small block text-faint">{expenses.length === 1 ? "1 receipt" : `${expenses.length} receipts`} · accounting only</span>
          </Fact>
          {!isZero(adv.released) ? (
            <Fact wide label="Released early">
              <p className="t-body flex items-center gap-1 text-ink">
                <Amt a={adv.released} />
                <Ext href={adv.releasedTxUrl} label="The release on BscScan" />
              </p>
              <p className="t-small text-faint">
                {adv.cap ? (
                  <>
                    Cap then <Amt a={adv.cap} />, rate {pct(adv.rateBps)}.{" "}
                  </>
                ) : null}
                <a className={inline} href="#early-payment">
                  The early payment
                </a>
              </p>
            </Fact>
          ) : null}
          {job.status === "Refunded" ? (
            <Fact wide label="Why it was refunded">
              <p className="t-body text-ink">{reason ? REFUND_REASON[reason].label : "Not known"}</p>
              {reason ? <p className="t-small text-faint">Signed by {REFUND_REASON[reason].by}</p> : null}
            </Fact>
          ) : null}
          {delivering ? (
            <Fact wide label="Time to deliver">
              <p className="t-body flex flex-wrap items-center gap-x-3 gap-y-1 text-ink">
                {clock ? (clock.passed ? "Past the deadline" : clock.left) : when(job.deadline)}
                {clock?.short && !clock.passed ? <Chip tone="danger">Short on time</Chip> : null}
              </p>
              <p className="t-small text-faint">
                {job.status === "Posted" && clock?.passed
                  ? "Claims closed"
                  : clock?.passed
                    ? "Delivery closed; refund possible since"
                    : earliest?.rule === "idleClaim"
                      ? "Delivery closes"
                      : "Delivery closes and a refund is possible from"}{" "}
                {when(job.deadline)}
                {/* a claimed posted job not started yet: the customer's refund opens at the idle-claim hour or the deadline, whichever comes first (spec 19, A15) */}
                {!clock?.passed && earliest?.rule === "idleClaim" ? `; the idle-claim refund ${earliest.now ? "has been open since" : "opens"} ${when(earliest.at)}` : null}
                {!clock?.passed && earliest?.rule === "deadline"
                  ? earliest.tie
                    ? ", even if work has started; the idle-claim hour ends then too, so it gives no earlier refund"
                    : ", even if work has started; this comes before the idle-claim hour ends"
                  : null}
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
              {job.status === "Created" && now > 0 ? (
                <p className="t-small text-faint">{left(job.deadline, now) === "Passed" ? "Passed before funding" : `${left(job.deadline, now)} to fund`}</p>
              ) : null}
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

/** The loading state, in the shape of the page: header, the panel with its track, then the 8/4 grid. */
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
        <div className="skel mt-12 h-10 w-56" />
        <div className="mt-7 rounded-card border border-line p-5 md:p-[30px]">
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
            {Array.from({ length: 6 }, (_, i) => (
              <span key={i} className="skel h-[3px] rounded-full" style={{ animationDelay: `${i * 120}ms` }} />
            ))}
          </div>
          <div className="skel mt-10 h-[46px]" />
          <div className="mt-8 grid gap-4 md:grid-cols-2">
            <div className="skel h-64" />
            <div className="skel h-64" />
          </div>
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
  // this browser's clock; the page's time is the chain's, worked out from it below (chainTime)
  const tick = useNow(30000);
  const valid = id !== null && isJobId(id);
  // a job that can still change refreshes every 15 seconds; an ended one is read once
  const [every, setEvery] = useState<number | undefined>(undefined);
  const got = useApi<JobDetail>(valid ? `/api/jobs/${id}` : null, every);
  const want = got && got.state === "ok" && OPEN.has(got.data.status) ? 15000 : undefined;
  if (want !== every) setEvery(want);
  // the limits JobVault enforces: the review period, the smallest ask, the 1 USDT credit line, the
  // credits a customer can grant and the penalty, all read from the contract by the API
  const rulesGot = useApi<Rules>(valid ? "/api/rules" : null);

  if (id === null || (valid && (!got || got.state === "loading"))) return <Loading id={id} />;

  if (!id) {
    return (
      <>
        <PageHeader back={BACK} title="Look up a job" lead="Paste a job ID to see its steps, its early payment, its receipt and every event behind them." />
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
        <Waiting
          problem={got.problem}
          message={got.message}
          what="the job's steps, its early payment (the escrow bar, both Agent ID records, the asks and answers), its two-step receipt and its event timeline, each linked to its transaction."
        />
      </>
    );
  }

  const answer = got as { state: "ok"; data: JobDetail; at?: number };
  // every time-based state (deadline passed, idle-claim refund open, review over, countdowns) is
  // judged by the chain's clock as the API last read it, moved on by this browser's ticks
  const now = chainTime(tick, answer.data.clock, answer.at);
  const job = atChainTime(answer.data, now);
  const ev = (name: string) => job.timeline.find((e) => e.event === name);

  const rules = rulesGot && rulesGot.state === "ok" ? rulesGot.data : null;
  const secs = rules ? rules.jobVault.reviewPeriodSeconds : REVIEW_SECS;
  // the review cutoff: JobVault's deliveredAt + REVIEW_PERIOD, the first second a dispute is refused
  const end = secs && job.deliveredAt ? new Date(Date.parse(job.deliveredAt) + secs * 1000) : null;
  const reviewEnd = end && !Number.isNaN(end.getTime()) ? end : null;
  const reviewOver = !!reviewEnd && now > 0 && reviewEnd.getTime() <= now;
  const c: Ctx = {
    job,
    op: job.operator ? nameOf(job.operator) : "whoever claims it",
    cust: nameOf(job.customer),
    ev,
    ruled: !!ev("DisputeResolved"),
    reviewOver,
    now,
    unsure: job.clock?.fromChain === false,
  };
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
              <span className="inline-flex" title="The job's state on chain is Accepted: the delivery was accepted and the rest of the price was paid out in that transaction.">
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

      <div className="mt-12 md:mt-14">
        <Negotiation job={job} rules={rules} now={now} reviewOver={reviewOver} />
      </div>

      <div className="mt-16 grid gap-12 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:gap-x-6">
        <div className="space-y-6 lg:col-span-8">
          {notice}
          <IdleClaimNotice c={c} grace={rules?.jobVault.claimStartGraceSeconds ?? GRACE_SECS} reviewSecs={secs} />
          <BriefPanel job={job} />
        </div>
        <div className="order-last lg:sticky lg:top-24 lg:order-none lg:col-span-4 lg:col-start-9 lg:row-span-2 lg:row-start-1 lg:self-start">
          <Facts c={c} now={now} reviewEnd={reviewEnd} />
        </div>
        <div className="lg:col-span-8 lg:row-start-2">
          <Timeline c={c} />
        </div>
      </div>
    </>
  );
}
