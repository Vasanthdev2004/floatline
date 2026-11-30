"use client";

import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { when, type DeclineMove, type JobDetail, type Rules, type WithdrawMove } from "@/lib/api";
import { advanceStatusState, limitedByTag, releaseNearDeadline } from "@/lib/negotiation";
import { Chip, Panel } from "@/components/ds";
import { ASKING, capWorkOf, isZero, lastAskOf, movesOf, nameOf, releaseOf, shown, type CapWork } from "./negotiation/amounts";
import { EscrowBar } from "./negotiation/EscrowBar";
import { JobTrack } from "./negotiation/JobTrack";
import { RecordCards } from "./negotiation/RecordCards";
import { Choices, SayBox, sayLines } from "./negotiation/SayToAgent";
import { Thread } from "./negotiation/Thread";
import { TwoStepReceipt } from "./negotiation/TwoStepReceipt";

// The job page's Early payment panel, read live from the API (GET /api/jobs/:jobId): the job's steps
// from its events, the escrow bar with the cap, the walk-away line, both Agent ID records with the cap
// worked out, the asks and answers as a thread, the two-step receipt, what to say to an agent, and
// the honesty text. The site never sends a transaction.

const B = ({ children }: { children: ReactNode }) => <b className="font-medium text-ink">{children}</b>;

/** Spec section 14, with A14's fee wording. Required wherever early payments are described. */
export const HONESTY =
  "An early payment is part of the customer's own escrowed price, paid to the operator early. The customer decides whether to release it, and the contract caps how much they can release by the operator's Agent ID record. If the operator does not deliver, the customer can get back only what is still in escrow; the released amount is written off against the operator's Agent ID and nobody reimburses the customer. The contract cannot take money back from a wallet. An Agent ID is not collateral. Nothing guarantees the work or any repayment. Floatline charges no protocol fee; each user pays BSC network gas. There are no returns for anyone.";

const asksWord = (n: number) => (n === 1 ? "1 ask" : `${n} asks`);

/** Where the early payment stands, in one or two sentences, with a warning when the clock is short. */
function standing(job: JobDetail, rules: Rules | null, now: number, op: string, cust: string, cap: CapWork | null): { text: ReactNode; warn: ReactNode } {
  const n = job.negotiation;
  const r = n.releasableNow;
  const left = n.maxAsks - n.asks;
  const live = ASKING.has(job.status);
  const release = releaseOf(job);
  const minAsk = rules?.negotiation.minAdvance ?? null;
  let warn: ReactNode = null;
  let text: ReactNode;
  switch (n.status) {
    case "Asked": {
      text = (
        <>
          <B>{op}</B> asked <B>{cust}</B> to release <B>{shown(n.openAsk)}</B> of the {shown(job.price)} early, ask #{n.openAskNo} of {n.maxAsks}. {cust} decides: release all, release part, or
          decline. Nothing moves until {cust} answers.{n.canWithdraw ? ` Until then ${op} can withdraw the ask; it still counts as one of the ${n.maxAsks}.` : ""}
        </>
      );
      if (releaseNearDeadline(job.deadline, now)) {
        warn = (
          <>
            Under 12 hours to the deadline, {when(job.deadline)}. If {op} does not deliver by then, {cust} can get back only what is still in escrow, and a release cannot be taken back.
          </>
        );
      }
      break;
    }
    case "Declined": {
      const d = [...movesOf(job)].reverse().find((m): m is DeclineMove => m.kind === "decline");
      const again =
        live && r?.askBlocker === 0 ? (
          <>
            {" "}
            {op} can ask again: {asksWord(left)} left.{d?.suggested ? ` An ask at ${shown(d.suggested)} shows as accepting the suggestion; a suggestion binds nobody.` : ""}
          </>
        ) : r?.askBlockedBecause ? (
          <> {r.askBlockedBecause}</>
        ) : null;
      text = (
        <>
          <B>{cust}</B> declined ask #{d?.askNo ?? n.asks} for <B>{shown(d?.asked)}</B>
          {d?.suggested ? (
            <>
              {" "}
              and suggested <B>{shown(d.suggested)}</B>
            </>
          ) : null}
          . Nothing was released.{again}
        </>
      );
      break;
    }
    case "Withdrawn": {
      const w = [...movesOf(job)].reverse().find((m): m is WithdrawMove => m.kind === "withdraw");
      const again =
        live && r?.askBlocker === 0 ? (
          <>
            {" "}
            {op} can ask again: {asksWord(left)} left, since the withdrawn ask still counts.
          </>
        ) : r?.askBlockedBecause ? (
          <> {r.askBlockedBecause}</>
        ) : null;
      text = (
        <>
          <B>{op}</B> withdrew ask #{w?.askNo ?? n.asks} for <B>{shown(w?.asked)}</B> before <B>{cust}</B> answered it. Nothing was released and no money moved.{again}
        </>
      );
      break;
    }
    case "Released": {
      text = (
        <>
          <B>{cust}</B> released <B>{shown(n.released)}</B> of the {shown(job.price)} to <B>{op}</B> early, on ask #{release?.askNo ?? n.asks}. The other {shown(n.inEscrow)} stays in escrow until the
          job ends. There is one release per job, so no more asks.
        </>
      );
      if (live) {
        warn = (
          <>
            {op} should deliver before the deadline, {when(job.deadline)}. If the work is not delivered by then, {cust} can refund the {shown(n.inEscrow)} still in escrow, and the{" "}
            {shown(n.released)} is written off against {op}&apos;s Agent ID.
          </>
        );
      }
      break;
    }
    case "Settled":
      text = (
        <>
          <B>{cust}</B> released <B>{shown(n.released)}</B> early on ask #{release?.askNo ?? n.asks}, and the job settled. A settled release no longer counts against <B>{op}</B>&apos;s
          limit.
        </>
      );
      break;
    case "WrittenOff": {
      const line = rules?.perId.minCreditPrincipal;
      const points = rules ? rules.perId.penaltyBps / 100 : null;
      text = (
        <>
          <B>{cust}</B> released <B>{shown(n.released)}</B> early on ask #{release?.askNo ?? n.asks}, then the job was refunded. The {shown(n.released)} is written off against <B>{op}</B>&apos;s
          Agent ID for good: it comes off what can be released to that Agent ID later
          {job.refund?.penalty ? (line && points ? `, and at ${shown(line)} or more it also cut the rate by ${points} points` : ", and it also cut the rate") : ""}.
        </>
      );
      break;
    }
    case "Lapsed":
      text = (
        <>
          Ask #{n.openAskNo ?? n.asks} for <B>{shown(n.openAsk)}</B> is still open, but nothing can be released on it: {job.status === "Delivered" ? "the work was delivered" : "the deadline passed"}.
          {live ? (n.canWithdraw ? ` ${cust} can still decline it, and ${op} can withdraw it.` : ` ${cust} can still decline it.`) : ""}
        </>
      );
      break;
    case "NoRelease": {
      const last = lastAskOf(job);
      text = (
        <>
          The job ended after {asksWord(n.asks)}, and nothing was released early.
          {last?.outcome === "declined"
            ? ` ${cust} declined the last one.`
            : last?.outcome === "withdrawn"
              ? ` ${op} withdrew the last one.`
              : last?.outcome === "lapsed"
                ? " The last one lapsed unanswered."
                : ""}
        </>
      );
      break;
    }
    default: {
      if (job.status === "Cancelled") {
        text = job.posted ? "Withdrawn before anyone claimed it. Nothing was asked or released." : "Cancelled before it was funded. Nothing was asked or released.";
      } else if (job.status === "Posted") {
        text = (
          <>
            Nobody can ask yet: the job is not claimed. The holder who claims this can ask <B>{cust}</B> for part of the price early, up to the cap its Agent ID record allows; {cust} decides.
          </>
        );
      } else if (job.status === "Created") {
        text = (
          <>
            Nothing is in escrow yet, so nobody can ask. Once <B>{cust}</B> funds it, <B>{op}</B> can ask for part of the price early.
            {cap ? (
              <>
                {" "}
                On {op}&apos;s record as it stands now, the cap would be <B>{shown(cap.cap)}</B>
                {cap.limitedBy ? `, ${limitedByTag(cap.limitedBy)}` : ""}.
              </>
            ) : null}
          </>
        );
      } else if (live && r?.askBlocker === 0) {
        text = (
          <>
            Nobody has asked yet. <B>{op}</B> can ask <B>{cust}</B> to release part of the price early: {minAsk ? `from ${shown(minAsk)} ` : ""}up to <B>{shown(r.cap)}</B>, the cap now
            {r.limitedBy ? `, ${limitedByTag(r.limitedBy)}` : ""}. {asksWord(left)} left. {cust} decides, and nothing moves without {cust}&apos;s release.
          </>
        );
      } else if (live) {
        text = <>Nobody has asked, and no ask is possible now. {r?.askBlockedBecause ?? ""}</>;
      } else if (job.status === "Delivered") {
        text = "Nobody asked for an early payment. The work is delivered, so asks are closed.";
      } else {
        text = "Nobody asked for an early payment on this job.";
      }
    }
  }
  return { text, warn };
}

export function Negotiation({ job, rules, now, reviewOver }: { job: JobDetail; rules: Rules | null; now: number; reviewOver: boolean }) {
  const op = nameOf(job.operator, "whoever claims it");
  const cust = nameOf(job.customer);
  const cap = capWorkOf(job);
  const [word, tone] = advanceStatusState(job.negotiation.status);
  const cancelled = job.status === "Cancelled";
  const { text, warn } = standing(job, rules, now, op, cust, cap);
  const answering = ASKING.has(job.status) && job.negotiation.openAskNo !== null && !isZero(job.negotiation.openAsk);
  return (
    <section aria-labelledby="early-h" id="early-payment" className="scroll-mt-24">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="early-h" className="t-h2 text-ink">
          Early payment
        </h2>
        <Chip tone={tone}>{word}</Chip>
      </div>
      <p className="t-body mt-3 max-w-[62ch] text-muted">
        The operator can ask the customer to release part of the escrowed price before delivering. The customer reads both Agent ID records and decides. Every move below is a transaction on chain.
      </p>

      <Panel className="mt-7 p-5 md:p-[30px]">
        <JobTrack job={job} now={now} reviewOver={reviewOver} />

        <div className="mt-7 border-t border-line pt-6">
          <p className="t-lead max-w-[780px] text-muted">{text}</p>
          {warn ? (
            <p className="t-small mt-3 flex max-w-[780px] items-start gap-2 text-ink">
              <TriangleAlert aria-hidden strokeWidth={1.75} className="mt-0.5 size-4 shrink-0 text-danger" />
              <span>{warn}</span>
            </p>
          ) : null}
          {answering ? <Choices job={job} rules={rules} op={op} cust={cust} /> : null}
        </div>

        {cancelled ? null : (
          <>
            <div className="mt-9">
              <EscrowBar job={job} cap={cap} op={op} cust={cust} now={now} />
            </div>
            <div className="mt-8">
              <RecordCards job={job} cap={cap} rules={rules} />
            </div>
            <div className="mt-9">
              <Thread job={job} op={op} cust={cust} />
            </div>
            <div className="mt-9 grid gap-4 lg:grid-cols-[1.2fr_1fr] lg:items-start">
              <TwoStepReceipt job={job} rules={rules} op={op} cust={cust} now={now} />
              <SayBox lines={sayLines(job, now)} jobId={job.jobId} />
            </div>
          </>
        )}

        <div className="mt-8 border-t border-line pt-5">
          <p className="t-small max-w-[80ch] text-faint">{HONESTY}</p>
        </div>
      </Panel>
    </section>
  );
}
