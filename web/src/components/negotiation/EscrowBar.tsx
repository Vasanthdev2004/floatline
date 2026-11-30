"use client";

import type { CSSProperties, ReactNode } from "react";
import { amountFromWei, whenParts, type Amount, type JobDetail } from "@/lib/api";
import { earliestRefund, limitedByTag, refundTag } from "@/lib/negotiation";
import { Money } from "@/components/ds";
import { cn } from "@/lib/utils";
import { capWhen, isZero, shareOf, shown, weiOf, type CapWork } from "./amounts";

// The price as one bar: released early (yellow), the open ask (hatched, still in escrow), what is
// still in escrow (raised), and a dashed marker at the cap, labelled with the term that bound it.
// Under it, one line on what each side ends with: the walk-away line while the work is undelivered.

/** The open ask: hatched in the accent, never a solid colour (it has not moved). Dark gold on paper. */
export const HATCH: CSSProperties = {
  backgroundImage: "repeating-linear-gradient(135deg, color-mix(in srgb, var(--accent-fg) 60%, transparent) 0 2px, transparent 2px 6px)",
};

type Part = { key: string; amount: Amount; className: string; style?: CSSProperties; text: string; long: string };

const B = ({ children }: { children: ReactNode }) => <b className="font-medium text-ink">{children}</b>;

export function EscrowBar({ job, cap, op, cust, now }: { job: JobDetail; cap: CapWork | null; op: string; cust: string; now: number }) {
  const n = job.negotiation;
  const price = job.price;
  const released = n.released;
  const ask = isZero(n.openAsk) ? null : n.openAsk;
  const ended = job.status === "Accepted" || job.status === "Refunded";
  const unfunded = job.status === "Created";

  // the rest of the price after the released part and the hatched ask
  let rest: Amount;
  let restText: string;
  let restSwatch: string;
  if (job.status === "Accepted") {
    rest = job.settlement?.operatorNet ?? amountFromWei(weiOf(price) - weiOf(released));
    restText = `paid to ${op} at settlement`;
    restSwatch = "bg-raised-2";
  } else if (job.status === "Refunded") {
    rest = job.refund?.customerAmount ?? amountFromWei(weiOf(price) - weiOf(released));
    restText = `refunded to ${cust}`;
    restSwatch = "bg-raised-2";
  } else if (unfunded) {
    rest = price;
    restText = "not in escrow yet";
    restSwatch = "";
  } else {
    rest = amountFromWei(weiOf(n.inEscrow) - weiOf(ask));
    restText = ask ? "the rest, still in escrow" : "still in escrow";
    restSwatch = "";
  }

  const parts: Part[] = [];
  if (!isZero(released)) parts.push({ key: "released", amount: released, className: "bg-accent text-accent-ink", text: shown(released), long: " released" });
  if (ask) parts.push({ key: "ask", amount: ask, className: "text-ink", style: HATCH, text: shown(ask), long: ` asked, #${n.openAskNo ?? n.asks}` });
  const restPart: Part = { key: "rest", amount: rest, className: cn(restSwatch, ended ? "text-ink" : "text-muted"), text: shown(rest), long: ended ? (job.status === "Accepted" ? " at settlement" : " refunded") : unfunded ? " not in escrow yet" : " in escrow" };

  const capShare = cap ? shareOf(cap.cap, price) : null;
  const flip = capShare !== null && capShare > 0.5;
  const capLabel = cap ? `cap ${shown(cap.cap)}${cap.limitedBy ? ` · ${limitedByTag(cap.limitedBy)}` : ""}` : "";

  const summary: string[] = [];
  if (!isZero(released)) summary.push(`Released early ${shown(released)}`);
  if (ask) summary.push(`asked ${shown(ask)}`);
  // a withdrawn ask moved nothing: the bar is the same as before it, so say it here
  if (n.status === "Withdrawn") {
    const w = [...n.thread].reverse().find((e) => e.type === "move" && e.kind === "withdraw");
    summary.push(w && w.type === "move" ? `ask #${w.askNo} withdrawn, nothing moved` : "ask withdrawn, nothing moved");
  }
  if (job.status === "Accepted") summary.push(`at settlement ${shown(rest)}`);
  else if (job.status === "Refunded") summary.push(`refunded ${shown(rest)}`);
  else if (!unfunded) summary.push(`still in escrow ${shown(n.inEscrow)}`);

  const head = unfunded ? "Price, not in escrow yet" : ended ? "Price" : job.status === "Posted" ? "Price in escrow" : "Price in escrow at funding";
  const aria =
    `Of ${shown(price)} USDT: ` +
    [
      !isZero(released) ? `${shown(released)} released early` : null,
      ask ? `${shown(ask)} asked and still in escrow` : null,
      `${shown(rest)} ${restText}`,
    ]
      .filter(Boolean)
      .join(", ") +
    (cap ? `. The record allowed at most ${shown(cap.cap)} ${capWhen(cap)}${cap.limitedBy ? `, ${limitedByTag(cap.limitedBy)}` : ""}.` : ".");

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-2">
        <div>
          <p className="t-micro text-faint">{head}</p>
          <Money a={price} size="lg" className="mt-1.5 block" />
        </div>
        {summary.length ? <p className="t-micro text-faint">{summary.join(" · ")}</p> : null}
      </div>

      <div
        role="img"
        aria-label={aria}
        className={cn("relative mb-2.5 flex h-[46px] rounded-ctl border", cap ? "mt-5 sm:mt-9" : "mt-5", unfunded ? "border-dashed border-line-strong bg-transparent" : "border-line bg-raised")}
      >
        {[...parts, restPart].map((p, i, all) => {
          const share = shareOf(p.amount, price);
          const isRest = p.key === "rest";
          return (
            <div
              key={p.key}
              className={cn(
                "t-mono flex h-full items-center overflow-hidden whitespace-nowrap text-[12.5px] font-medium",
                p.className,
                i === 0 && "rounded-l-[7px]",
                i === all.length - 1 && "rounded-r-[7px]",
                isRest ? "min-w-0 flex-1" : "shrink-0",
                p.key === "ask" && "border-r border-dashed border-line-strong",
              )}
              style={{ ...(isRest ? {} : { width: `${share * 100}%` }), ...p.style }}
            >
              {share >= 0.1 || isRest ? (
                <span className={cn("px-3", isRest && "ml-auto", p.key === "ask" && "mx-2 rounded-tag bg-surface/85 px-1.5 py-0.5")}>
                  {p.text}
                  <span className="max-sm:hidden">{p.long}</span>
                </span>
              ) : null}
            </div>
          );
        })}
        {cap && capShare !== null ? (
          // on phones the label sits in the key below, where it cannot run past the panel's edge
          <div aria-hidden className="absolute -bottom-2 -top-2 w-0 border-l-[1.5px] border-dashed border-ink sm:-top-[26px]" style={{ left: `${capShare * 100}%` }}>
            <span className={cn("t-mono absolute top-0 whitespace-nowrap bg-surface text-[11.5px] font-medium leading-4 text-ink max-sm:hidden", flip ? "right-1.5 pl-1" : "left-1.5 pr-1")}>{capLabel}</span>
          </div>
        ) : null}
      </div>

      <ul className="t-small flex flex-wrap gap-x-5 gap-y-1.5 text-muted">
        {!isZero(released) ? (
          <li className="flex items-center gap-1.5">
            <i aria-hidden className="inline-block size-2.5 rounded-[2px] bg-accent" />
            released early
          </li>
        ) : null}
        {ask ? (
          <li className="flex items-center gap-1.5">
            <i aria-hidden className="inline-block size-2.5 rounded-[2px] border border-line-strong" style={HATCH} />
            {job.negotiation.status === "Lapsed" ? "asked, lapsed: still in escrow" : "asked, still in escrow"}
          </li>
        ) : null}
        <li className="flex items-center gap-1.5">
          <i aria-hidden className={cn("inline-block size-2.5 rounded-[2px] border", unfunded ? "border-dashed border-line-strong" : "border-line-strong", restSwatch || "bg-raised")} />
          {restText}
        </li>
        {cap ? (
          <li className="flex flex-wrap items-center gap-x-1.5">
            <i aria-hidden className="inline-block h-2.5 w-0 border-l-[1.5px] border-dashed border-ink" />
            <span className="t-mono whitespace-nowrap text-[12px] text-ink sm:hidden">{capLabel}</span>
            {cap.when === "now"
              ? "the most the record allows now"
              : cap.when === "if-funded"
                ? "the most the record would allow if funded now"
                : `the most the record allowed ${capWhen(cap)}`}
          </li>
        ) : null}
      </ul>

      <EndsLine job={job} op={op} cust={cust} late={now > 0 && Date.parse(job.deadline) <= now} />
    </div>
  );
}

/** What each side ends with: the walk-away line while the work is undelivered, else how it stands or ended. */
function EndsLine({ job, op, cust, late }: { job: JobDetail; op: string; cust: string; late: boolean }) {
  const n = job.negotiation;
  const released = n.released;
  const hasRelease = !isZero(released);
  let body: ReactNode = null;
  if ((job.status === "Funded" || job.status === "InProgress") && n.ifWalkAway && late) {
    const w = n.ifWalkAway;
    body = (
      <>
        The deadline has passed and the work is not delivered. <B>{cust}</B> can refund the <B>{shown(w.customerRecovers)}</B> still in escrow now
        {isZero(w.keptByOperator) ? (
          "; nothing was released early."
        ) : (
          <>
            . The <B>{shown(w.keptByOperator)}</B> already released stays with {op} and is then written off against its Agent ID. Nobody reimburses {cust}.
          </>
        )}
      </>
    );
  } else if ((job.status === "Funded" || job.status === "InProgress") && n.ifWalkAway) {
    const w = n.ifWalkAway;
    // a claimed posted job not started yet: the customer's earliest refund is the idle-claim hour or
    // the deadline, whichever comes first (spec 19, A15)
    const idle = earliestRefund(n.idleClaimRefund, job);
    const idleAt = whenParts(idle?.at);
    const idleWhen = idleAt ? `${idleAt.day.replace(/ \d{4}$/, "")}, ${idleAt.time}` : "";
    body = isZero(w.keptByOperator) ? (
      <>
        If <B>{op}</B> walks away now, <B>{cust}</B> can get back all <B>{shown(w.customerRecovers)}</B>{" "}
        {idle?.now && idleAt ? (
          "now, by refunding the idle claim"
        ) : idle?.rule === "deadline" && idleAt ? (
          <>
            from <B>{idleWhen}</B>, the deadline, {idle.tie ? "when the idle-claim hour also ends" : "which comes before the idle-claim hour ends"}
          </>
        ) : idleAt ? (
          <>
            from <B>{idleWhen}</B> if work has not started, otherwise after the deadline
          </>
        ) : (
          "after the deadline"
        )}
        . Nothing has been released early.
      </>
    ) : (
      <>
        If <B>{op}</B> walks away now, <B>{cust}</B> can get back <B>{shown(w.customerRecovers)}</B> after the deadline. The <B>{shown(w.keptByOperator)}</B> already released stays with {op} and is
        written off against its Agent ID. Nobody reimburses {cust}.
      </>
    );
  } else if (job.status === "Delivered") {
    body = (
      <>
        The work is delivered. The <B>{shown(n.inEscrow)}</B> still in escrow goes to <B>{op}</B> at settlement, unless a dispute ends in a refund to <B>{cust}</B>
        {hasRelease ? <>; the {shown(released)} released early would then be written off against {op}&apos;s Agent ID</> : null}.
      </>
    );
  } else if (job.status === "Posted") {
    body = (
      <>
        Nobody has claimed it yet. If nobody claims it before the deadline, <B>{cust}</B> can withdraw the full <B>{shown(job.price)}</B>.
      </>
    );
  } else if (job.status === "Created") {
    body = (
      <>
        Nothing is in escrow until <B>{cust}</B> funds the job.
      </>
    );
  } else if (job.status === "Accepted") {
    const net = job.settlement?.operatorNet ?? null;
    body = hasRelease ? (
      <>
        Settled. <B>{op}</B> got <B>{shown(released)}</B> early and <B>{shown(net)}</B> at settlement: the full {shown(job.price)}.
      </>
    ) : (
      <>
        Settled. <B>{op}</B> got the full <B>{shown(net ?? job.price)}</B> at settlement.
      </>
    );
  } else if (job.status === "Refunded") {
    const back = job.refund?.customerAmount ?? null;
    const why = refundTag(job.refund?.reason);
    const head = why ? `Refunded ${why}.` : "Refunded.";
    body = hasRelease ? (
      <>
        {head} <B>{cust}</B> got back <B>{shown(back)}</B>, what was still in escrow. The <B>{shown(released)}</B> released early stayed with {op} and is written off against its Agent ID.
        Nobody reimbursed {cust}.
      </>
    ) : (
      <>
        {head} <B>{cust}</B> got the full <B>{shown(back ?? job.price)}</B> back.
      </>
    );
  }
  if (!body) return null;
  return <p className="t-body mt-5 rounded-r-ctl border-l-2 border-line-strong bg-raised/60 px-4 py-3.5 text-muted">{body}</p>;
}
