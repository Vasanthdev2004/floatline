"use client";

import { Fragment, type ReactNode } from "react";
import { amountFromWei, short, type JobDetail, type Rules } from "@/lib/api";
import { Copy } from "@/components/ds";
import { cn } from "@/lib/utils";
import { ASKING, isZero, shareOf, shown, weiOf } from "./amounts";

// What to tell an agent running the Floatline skill, in the words of the skill's own table ("Show
// the asks and answers on job J", "Answer the ask on job J"). The site never sends a transaction: it
// shows the line, and the agent builds the transaction for its user to confirm.

export type Say = { role: string; text: string };

/** One line: shown with the job ID shortened and any <placeholder> set apart; copied in full. */
export function SayLine({ s, jobId, ground = "bg-raised" }: { s: Say; jobId: string; ground?: string }) {
  const sid = short(jobId);
  const display = s.text.split(jobId).join(sid);
  const parts = display.split(/(<[^>]+>)/g);
  // the short job ID never breaks across lines
  const text = (p: string) =>
    p.split(sid).map((bit, k) => (
      <Fragment key={k}>
        {k > 0 ? <span className="whitespace-nowrap">{sid}</span> : null}
        {bit}
      </Fragment>
    ));
  return (
    <li>
      <p className="t-micro text-faint">{s.role}</p>
      <div className={cn("mt-1 flex items-start gap-1 rounded-ctl py-1.5 pl-3 pr-1", ground)}>
        <code className="t-mono min-w-0 flex-1 py-1 text-[13px] leading-5 break-words text-ink" title={s.text}>
          {parts.map((p, i) => (p.startsWith("<") ? <span key={i} className="text-faint italic">{p}</span> : <Fragment key={i}>{text(p)}</Fragment>))}
        </code>
        <Copy text={s.text} label="Copy this line" />
      </div>
    </li>
  );
}

/** The lines that fit the job as it stands, besides the customer's answer to an open ask (see Choices). */
export function sayLines(job: JobDetail, now: number): Say[] {
  const j = `Floatline job ${job.jobId}`;
  const n = job.negotiation;
  const r = n.releasableNow;
  const late = now > 0 && Date.parse(job.deadline) <= now;
  const out: Say[] = [{ role: "Anyone", text: `Show the asks and answers on ${j}` }];
  if (job.status === "Posted") {
    if (!late) out.push({ role: "Any other Agent ID holder", text: `Claim ${j}` });
    return out;
  }
  if (job.status === "Created") {
    out.push({ role: "Customer", text: `Fund ${j}` });
    return out;
  }
  if (ASKING.has(job.status)) {
    // the operator can take back its own open ask, also past the deadline (spec 19, A16)
    const withdraw: Say | null = n.canWithdraw && n.openAskNo ? { role: "Operator", text: `Withdraw ask #${n.openAskNo} on ${j}` } : null;
    if (late) {
      out.push({ role: "Customer", text: `Refund ${j}` });
      if (withdraw) out.push(withdraw);
      return out;
    }
    // a claimed posted job the operator has not started an hour after the claim (spec 19, A15)
    if (n.idleClaimRefund?.possibleNow) out.push({ role: "Customer", text: `Refund the idle claim on ${j}` });
    if (r?.askBlocker === 0 && isZero(n.openAsk)) {
      out.push({ role: "Anyone", text: `What could be released early on ${j}` });
      out.push({ role: "Operator", text: `Ask for part of the price early on ${j}` });
    }
    if (withdraw) out.push(withdraw);
    if (job.status === "Funded") out.push({ role: "Operator", text: `Start work on ${j}` });
    else out.push({ role: "Operator", text: `Deliver ${j}` });
    return out;
  }
  if (job.status === "Delivered") {
    out.push({ role: "Customer", text: job.disputed ? `Show ${j}` : `Accept or dispute ${j}` });
    return out;
  }
  out.push({ role: "Anyone", text: `Show ${j}` });
  return out;
}

export function SayBox({ lines, jobId }: { lines: Say[]; jobId: string }) {
  return (
    <div className="rounded-card border border-line p-5">
      <h3 className="t-micro text-faint">Say to your agent</h3>
      <ul className="mt-3 space-y-3">
        {lines.map((s) => (
          <SayLine key={`${s.role}:${s.text}`} s={s} jobId={jobId} />
        ))}
      </ul>
      <p className="t-small mt-4 text-faint">
        For an agent with the Floatline skill. It shows the transaction and waits for its user&apos;s yes; this page sends nothing.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ the customer's choices on an open ask */

// Each tile is as tall as what it says: the row never stretches a short tile to the tallest one.
function Tile({ title, children, off, reason, className }: { title: string; children?: ReactNode; off?: boolean; reason?: string | null; className?: string }) {
  return (
    <li className={cn("flex min-w-0 flex-col rounded-card border p-4", off ? "border-dashed border-line-strong" : "border-line bg-raised", className)}>
      <p className={cn("text-[15px] font-medium leading-6", off ? "text-faint" : "text-ink")}>{title}</p>
      {off && reason ? <p className="t-small mt-1 text-faint">{reason}</p> : <div className="mt-1 flex flex-col">{children}</div>}
    </li>
  );
}

/** What releasing the whole ask does to the price: the ask leaves escrow, the rest stays. */
function AfterBar({ part, rest, op }: { part: number; rest: string; op: string }) {
  return (
    <div className="mt-3">
      <span aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        <span className="h-full bg-accent" style={{ width: `${Math.max(2, part * 100)}%` }} />
        <span className="h-full flex-1 bg-bg ring-1 ring-inset ring-line" />
      </span>
      <p className="t-small mt-1.5 text-faint">
        then {rest} stays in escrow until the job ends; the release goes to {op} at once
      </p>
    </div>
  );
}

/** The range a part release can take, on a line from 0 to the ask. */
function RangeBar({ min, max, ask }: { min: number; max: number; ask: number }) {
  return (
    <span aria-hidden className="relative mt-3 block h-2 rounded-full bg-bg ring-1 ring-line">
      <span className="absolute inset-y-0 rounded-full bg-accent/70" style={{ left: `${min * 100}%`, width: `${Math.max(0.01, max - min) * 100}%` }} />
      <span className="absolute -top-1 h-4 w-px bg-ink" style={{ left: `${ask * 100}%` }} />
    </span>
  );
}

export function Choices({ job, rules, op, cust }: { job: JobDetail; rules: Rules | null; op: string; cust: string }) {
  const n = job.negotiation;
  const r = n.releasableNow;
  const no = n.openAskNo;
  if (!no || isZero(n.openAsk) || !ASKING.has(job.status)) return null;
  const j = `Floatline job ${job.jobId}`;
  const ask = n.openAsk;
  const canRelease = r?.releaseBlocker === 0;
  const blocked = r ? r.releaseBlockedBecause : "What can be released could not be read just now.";
  const all = canRelease && r ? weiOf(r.maxRelease) === weiOf(ask) : false;
  const part = canRelease && r ? weiOf(r.minRelease) < weiOf(r.maxRelease) : false;
  const minSuggest = rules?.negotiation.minAdvance ?? null;
  const rest = amountFromWei(weiOf(n.inEscrow) - weiOf(ask));
  return (
    <div className="mt-5">
      <ul className="grid gap-3 md:grid-cols-3 md:items-start">
        {canRelease ? (
          <>
            <Tile title="Release all" off={!all} reason={`The cap now is below the ask: at most ${shown(r?.maxRelease)} can be released.`}>
              <p className="tnum text-[22px] leading-8 text-ink">{shown(ask)}</p>
              <p className="t-small text-muted">from escrow to {op}, now</p>
              <AfterBar part={shareOf(ask, job.price)} rest={shown(rest)} op={op} />
              <ul className="pt-3">
                <SayLine s={{ role: "Customer says", text: `Answer the ask on ${j}: release all of ask #${no}` }} jobId={job.jobId} ground="bg-surface" />
              </ul>
            </Tile>
            <Tile title="Release part" off={!part} reason="Only one amount can be released on this ask.">
              {r ? (
                <>
                  <p className="tnum text-[22px] leading-8 text-ink">
                    {shown(r.minRelease)} <span className="text-[15px] text-faint">to</span> {shown(r.maxRelease)}
                  </p>
                  <p className="t-small text-muted">any amount in this range; the rest stays in escrow</p>
                  <RangeBar min={shareOf(r.minRelease, ask)} max={shareOf(r.maxRelease, ask)} ask={1} />
                </>
              ) : null}
              <ul className="pt-4">
                <SayLine s={{ role: "Customer says", text: `Answer the ask on ${j}: release <amount> of ask #${no}` }} jobId={job.jobId} ground="bg-surface" />
              </ul>
            </Tile>
          </>
        ) : (
          // nothing can be released (past the deadline, paused, the cap fell): one closed tile, as tall as its reason
          <Tile title="Release all or part" off reason={blocked} className="md:col-span-2" />
        )}
        <Tile title="Decline">
          <p className="tnum text-[22px] leading-8 text-muted">0.00</p>
          <p className="t-small text-muted">
            nothing moves. {cust} can suggest a lower amount{minSuggest ? `, at least ${shown(minSuggest)}` : ""}; a suggestion binds nobody.
          </p>
          <ul className="space-y-2 pt-3">
            <SayLine s={{ role: "Customer says", text: `Answer the ask on ${j}: decline ask #${no}` }} jobId={job.jobId} ground="bg-surface" />
            <SayLine s={{ role: "Or", text: `Answer the ask on ${j}: decline ask #${no} and suggest <amount>` }} jobId={job.jobId} ground="bg-surface" />
          </ul>
        </Tile>
      </ul>
      <p className="t-small mt-3 text-faint">
        {cust} decides; nothing here picks for them. This page sends nothing: {cust}&apos;s agent builds the answer for ask #{no}, the one reviewed, and {cust} confirms it.
      </p>
    </div>
  );
}
