"use client";

import { useEffect, type ReactNode } from "react";
import { amountFromWei, short, when, type Amount, type JobDetail, type ReceiptStep, type Rules } from "@/lib/api";
import { Chip, Hash } from "@/components/ds";
import { refundTag } from "@/lib/negotiation";
import { cn } from "@/lib/utils";
import { isZero, shown, weiOf } from "./amounts";

// Where the price goes, in at most two transactions: the early release, then the settlement or the
// refund. What leaves JobVault across them adds up to the price. On an open job the steps still to
// come are drawn faint, with what they would pay as the escrow stands now.

type Row = { key: string; n: number; title: ReactNode; amount: Amount | null; to: ReactNode; pending?: boolean; tx?: string | null; txUrl?: string | null; note?: ReactNode };

function label(to: string | null, op: string, cust: string, addr: string): string {
  if (to === "Operator") return op;
  if (to === "Customer") return cust;
  return to || short(addr);
}

/** "Release", "Settlement", or "Refund for an idle claim": a refund carries its reason in words. */
function stepTitle(s: ReceiptStep, job: JobDetail): string {
  if (s.kind === "release") return "Release";
  if (s.kind === "settlement") return "Settlement";
  const why = refundTag(job.refund?.reason);
  return why ? `Refund ${why}` : "Refund";
}

export function TwoStepReceipt({ job, rules, op, cust, now }: { job: JobDetail; rules: Rules | null; op: string; cust: string; now: number }) {
  const n = job.negotiation;
  const r = job.receipt;
  // /job/?id=…#breakdown lands here (links from the report and the home page)
  useEffect(() => {
    if (window.location.hash === "#breakdown") document.getElementById("breakdown")?.scrollIntoView({ block: "start" });
  }, []);

  const rows: Row[] = [];
  let total: Amount = job.price;
  let adds = false;
  if (r) {
    r.steps.forEach((s, i) => {
      s.transfers.forEach((t, j) =>
        rows.push({
          key: `${s.tx}:${t.logIndex}`,
          n: i + 1,
          title: j === 0 ? `${stepTitle(s, job)}, ${when(s.at)}` : null,
          amount: t.amount,
          to: `${t.fromLabel || short(t.from)} → ${label(t.toLabel, op, cust, t.to)}`,
          tx: j === 0 ? s.tx : null,
          txUrl: j === 0 ? s.txUrl : null,
        }),
      );
    });
    total = r.paidOut;
    adds = r.addsUpToPrice;
  } else if (job.status !== "Cancelled") {
    const released = n.released;
    const rest = amountFromWei(weiOf(job.price) - weiOf(released));
    const who = job.operator ? op : "whoever claims it";
    // past the deadline an undelivered job can no longer be delivered, so it can only be refunded (A2)
    const late = (job.status === "Funded" || job.status === "InProgress") && now > 0 && Date.parse(job.deadline) <= now;
    if (!isZero(released)) {
      rows.push({ key: "release", n: 1, title: `Release, ${when(job.advance.releasedAt)}`, amount: released, to: `JobVault → ${who}`, tx: job.advance.releasedTx, txUrl: job.advance.releasedTxUrl });
    } else if (n.status === "Lapsed" || job.status === "Delivered" || late) {
      // after delivery or the deadline nothing can be released, even on an ask still open (A2)
      rows.push({
        key: "release",
        n: 1,
        title: n.status === "Lapsed" ? `No release: ask #${n.openAskNo ?? n.asks} lapsed` : "No release",
        amount: null,
        to: job.status === "Delivered" ? "nothing can be released after delivery" : "nothing can be released after the deadline",
        pending: true,
      });
    } else {
      rows.push({
        key: "release",
        n: 1,
        title: isZero(n.openAsk) ? "Release, if one is asked and given" : `Release, if ${cust} releases ask #${n.openAskNo ?? n.asks}`,
        amount: null,
        to: isZero(n.openAsk) ? "nothing released early" : `up to ${shown(n.releasableNow?.maxRelease && !isZero(n.releasableNow.maxRelease) ? n.releasableNow.maxRelease : n.openAsk)} → ${who}`,
        pending: true,
      });
    }
    if (late) {
      rows.push({
        key: "refund",
        n: 2,
        title: "Refund, possible now: the deadline has passed",
        amount: rest,
        to: `JobVault → ${cust}`,
        pending: true,
        note: !isZero(released) ? <>with the {shown(released)} released early written off against {op}&apos;s Agent ID</> : <>nothing was released early</>,
      });
    } else rows.push({
      key: "settle",
      n: 2,
      // finalizeDelivery at the review's end only when nothing was disputed
      title:
        job.status === "Created"
          ? "Settlement, once funded and delivered"
          : job.status === "Delivered"
            ? job.disputed
              ? `Settlement, if ${cust} accepts or a ruling settles it`
              : `Settlement, when ${cust} accepts or the review ends`
            : "Settlement, after delivery",
      amount: rest,
      to: `JobVault → ${who}`,
      pending: true,
      note: n.idleClaimRefund?.possibleNow ? (
        <>or a refund of the same {shown(rest)} to {cust}, possible now: the claim has sat idle for an hour</>
      ) : (
        <>
          or a refund of the same {shown(rest)} to {cust}
          {!isZero(released) ? <>, with the {shown(released)} written off</> : null}
        </>
      ),
    });
  }
  if (!rows.length) return null;

  // credit: only the customer's own acceptance after a release of at least the line counts, once a pair
  let credit: ReactNode = null;
  const s = job.settlement;
  if (s) {
    const line = rules?.perId.minCreditPrincipal ?? null;
    const ruled = job.timeline.some((e) => e.event === "DisputeResolved");
    const released = s.releasedEarly;
    let why: ReactNode;
    if (s.credited) {
      const c = job.creditChange;
      why = c ? (
        <>
          Credited to {op}&apos;s Agent ID: its rate went from {c.beforeBps / 100}% to {c.afterBps / 100}%.
        </>
      ) : (
        `Credited to ${op}'s Agent ID.`
      );
    } else if (isZero(released)) why = "Nothing was released early, so there was nothing to credit.";
    else if (!s.acceptedByCustomer) why = ruled ? "Settled on the Safe's ruling, so it was not credited." : `${op} finalized after the review period. Only the customer's own acceptance is credited.`;
    else if (line && weiOf(released) < weiOf(line)) why = `The release was ${shown(released)}, under the ${shown(line)} line, so it does not count toward credit.`;
    else why = `Not credited: this pair already has its one credit, or ${cust} has granted all its credits.`;
    credit = <p className="t-small mt-3 border-t border-line pt-3 text-muted">{why}</p>;
  }

  return (
    <section id="breakdown" aria-labelledby="receipt-h" className="scroll-mt-24 rounded-card border border-line p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="receipt-h" className="t-micro text-faint">
          Where the {shown(job.price)} goes
        </h3>
        {r ? adds ? <Chip tone="good">Adds up to the price</Chip> : <Chip tone="danger">Does not add up to the price</Chip> : <Chip tone="open">Not settled yet</Chip>}
      </div>
      <ol className="mt-2">
        {rows.map((row, i) => {
          const last = i === rows.length - 1 || rows[i + 1].n !== row.n;
          return (
            <li key={row.key} className={cn("grid grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 py-2.5", last && "border-b border-line", row.pending && "text-faint")}>
              <span className="relative flex justify-center">
                {row.title ? (
                  <span
                    aria-hidden
                    className={cn("t-mono grid size-[22px] place-items-center rounded-full border text-[11px]", row.pending ? "border-dashed border-line-strong text-faint" : "border-line-strong bg-raised text-ink")}
                  >
                    {row.n}
                  </span>
                ) : null}
              </span>
              <span className="min-w-0">
                {row.title ? <span className={cn("t-small block", row.pending ? "text-faint" : "text-ink")}>{row.title}</span> : null}
                <span className="t-small block text-muted">{row.to}</span>
                {row.note ? <span className="t-small block text-faint">{row.note}</span> : null}
                {row.tx ? <Hash value={row.tx} href={row.txUrl} label="transaction hash" className="-ml-0.5 mt-0.5" /> : null}
              </span>
              <span className={cn("tnum whitespace-nowrap pt-0.5 text-right text-[14px]", row.pending ? "text-faint" : "text-ink")}>
                {row.amount ? shown(row.amount) : "—"}
              </span>
            </li>
          );
        })}
        <li className="grid grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 pt-3 font-medium">
          <span />
          <span className="t-small text-ink">{r ? "Total out of JobVault" : "Total"}</span>
          <span className="tnum text-right text-[14px] text-ink">{shown(total)}</span>
        </li>
      </ol>
      {credit}
    </section>
  );
}
