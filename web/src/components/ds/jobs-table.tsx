"use client";

import { ChevronRight } from "lucide-react";
import type { Amount, Job } from "@/lib/api";
import { ago, pct, share, short, useNow, when } from "@/lib/api";
import { advanceStatusState } from "@/lib/negotiation";
import { cn, jobPriceMorph } from "@/lib/utils";
import { Identicon } from "./identicon";
import { Money } from "./money";
import { nextStep, StatusWord } from "./status";

// Jobs as a table: one row per job, the row is the only link (to the job page). Each party has its
// wallet's pixel mark. Under an open job's state is who has to act next and how long they have. The
// early payment column carries the negotiation's status (spec 19, A8) and, once anything was asked
// or released, the amount as a small bar against the price with the cap marked. Addresses are
// shortened, the price is right-aligned with tabular figures, the time is relative. Below 1024px
// every row becomes a compact card. `side` hides the party a list belongs to (the credit page).

/** A party: the wallet's mark, the Agent ID name the chain gives, and the shortened address. */
function Who({ p, empty = "Not given" }: { p: Job["operator"]; empty?: string }) {
  if (!p) return <span className="t-small text-faint">{empty}</span>;
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <Identicon address={p.address} size={24} />
      <span className="flex min-w-0 flex-col">
        <span className={cn("truncate text-[14px] leading-5", p.agentId ? "text-ink" : "text-faint")}>{p.agentId || "No Agent ID name"}</span>
        <span className="t-mono text-[12px] leading-4 text-faint">{short(p.address)}</span>
      </span>
    </span>
  );
}

/** The mark and the name on one line, for the phone card. */
function WhoLine({ p, empty = "Not given" }: { p: Job["operator"]; empty?: string }) {
  if (!p) return <span className="t-small text-faint">{empty}</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Identicon address={p.address} size={24} />
      <span className={cn("truncate text-[14px] leading-6", p.agentId ? "text-ink" : "t-mono text-muted")}>{p.agentId || short(p.address)}</span>
    </span>
  );
}

// A posted job's empty operator cell: still open to claim, or ended that way.
const unclaimed = (job: Job) => (job.posted ? (job.status === "Posted" ? "Not claimed yet" : "Never claimed") : undefined);

const isZero = (a: Amount) => {
  try {
    return BigInt(a.wei) === 0n;
  } catch {
    return true;
  }
};

/**
 * The amount a row's bar draws: what was released early, else the open ask (hatched: asked, nothing
 * moved). Null when nothing was asked or released, or the last ask was declined or ended unpaid.
 */
function shown(job: Job): { amount: Amount; asked: boolean } | null {
  const a = job.advance;
  if (!isZero(a.released)) return { amount: a.released, asked: false };
  if (!isZero(a.openAsk) && (a.status === "Asked" || a.status === "Lapsed")) return { amount: a.openAsk, asked: true };
  return null;
}

// The bar is the amount as a share of the job's price. Released early on an open job is yellow;
// once the job settled it goes quiet, and a write-off is red. The tick is the cap the latest ask or
// the release carried.
const FILL: Record<string, string> = { Released: "bg-accent", Settled: "bg-faint", WrittenOff: "bg-danger" };

function ShareBar({ job, className }: { job: Job; className?: string }) {
  const s = shown(job);
  if (!s) return null;
  const a = job.advance;
  const cap = a.cap ? share(a.cap, job.price) : null;
  return (
    <span aria-hidden className={cn("relative block h-1 w-14 shrink-0 rounded-full bg-raised-2", className)}>
      <span
        className={cn("absolute inset-y-0 left-0 rounded-full", s.asked ? cn("calc-held", a.status === "Lapsed" && "opacity-50") : FILL[a.status] || "bg-faint")}
        style={{ width: `${Math.max(4, share(s.amount, job.price) * 100).toFixed(1)}%` }}
      />
      {cap !== null ? <span className="absolute -inset-y-0.5 w-px bg-ink/60" style={{ left: `${(cap * 100).toFixed(1)}%` }} /> : null}
    </span>
  );
}

/** The line under the amount: "40% of the price", "ask #2" for an open ask, or "after 2 asks" when nothing is left to draw. */
function detail(job: Job): string {
  const a = job.advance;
  const s = shown(job);
  if (s && !s.asked) return `${Math.round(share(s.amount, job.price) * 100)}% of the price`;
  if (s) return `ask #${a.asks}`;
  return a.asks ? `after ${a.asks} ${a.asks === 1 ? "ask" : "asks"}` : "";
}

/** The tooltip: the cap and the rate the latest ask or the release carried. */
const capTitle = (job: Job) => (job.advance.cap ? `Cap ${job.advance.cap.usdt} USDT at a ${pct(job.advance.rateBps)} rate` : undefined);

function EarlyCell({ job }: { job: Job }) {
  const [word, tone] = advanceStatusState(job.advance.status);
  if (job.advance.status === "None") return <span className="t-small text-faint">{word}</span>;
  const s = shown(job);
  const more = detail(job);
  return (
    <span className="flex flex-col" title={capTitle(job)}>
      {s ? (
        <span className="flex items-center gap-2.5">
          <Money a={s.amount} tone={s.asked ? "muted" : "ink"} className="text-[14px] leading-5" />
          <ShareBar job={job} />
        </span>
      ) : null}
      <span className={cn(s ? "text-[12px] leading-4" : "text-[13px] leading-5", tone === "danger" ? "text-danger" : s ? "text-faint" : "text-muted")}>
        {word}
        {more ? (
          <span className="text-faint">
            {" "}
            <span aria-hidden>·</span> {more}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** Who has to act next, under the state of an open job. */
function Next({ job, now, className }: { job: Job; now: number; className?: string }) {
  const step = nextStep(job, now);
  if (!step) return null;
  return <span className={cn("text-[12px] leading-4 text-faint", className)}>{step}</span>;
}

export function JobsTable({ jobs, side, label, className }: { jobs: Job[]; side?: "operator" | "customer"; label: string; className?: string }) {
  const now = useNow(15000);
  const showOperator = side !== "operator";
  const showCustomer = side !== "customer";
  const th = "t-micro h-9 px-4 font-medium text-faint first:pl-5 last:pr-5";
  const td = "px-4 py-3 align-middle first:pl-5 last:pr-5";
  return (
    <div className={cn("overflow-hidden card rounded-card border border-line", className)}>
      {/* Desktop: a table. */}
      <table className="hidden w-full border-collapse text-left lg:table">
        <caption className="sr-only">{label}</caption>
        <thead className="bg-surface">
          <tr>
            <th scope="col" className={th}>Job</th>
            {showOperator ? <th scope="col" className={th}>Operator</th> : null}
            {showCustomer ? <th scope="col" className={th}>Customer</th> : null}
            <th scope="col" className={th}>State</th>
            <th scope="col" className={th}>Early payment</th>
            <th scope="col" className={cn(th, "text-right")}>Price</th>
            <th scope="col" className={cn(th, "text-right")}>Created</th>
            <th scope="col" className="w-11 pr-3">
              <span className="sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.jobId} className="group relative border-t border-line transition-colors duration-150 hover:bg-surface">
              <td className={td}>
                <a
                  href={`/job/?id=${job.jobId}`}
                  className="t-mono text-ink after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
                  aria-label={`Open job ${short(job.jobId)}, ${job.price.usdt} USDT, created ${when(job.createdAt)}`}
                >
                  {short(job.jobId)}
                </a>
              </td>
              {showOperator ? (
                <td className={cn(td, "max-w-[220px]")}>
                  <Who p={job.operator} empty={unclaimed(job)} />
                </td>
              ) : null}
              {showCustomer ? (
                <td className={cn(td, "max-w-[220px]")}>
                  <Who p={job.customer} />
                </td>
              ) : null}
              <td className={td}>
                <span className="flex flex-col">
                  <StatusWord status={job.status} disputed={job.disputed} />
                  <Next job={job} now={now} />
                </span>
              </td>
              <td className={td}>
                <EarlyCell job={job} />
              </td>
              <td className={cn(td, "text-right")}>
                <span className="inline-block" style={jobPriceMorph(job.jobId)}>
                  <Money a={job.price} className="text-[14px]" />
                </span>
              </td>
              <td className={cn(td, "t-small whitespace-nowrap text-right text-faint")} title={when(job.createdAt)}>
                {ago(job.createdAt, now) || " "}
              </td>
              <td className="w-11 pr-3 align-middle">
                <ChevronRight
                  aria-hidden
                  strokeWidth={1.5}
                  className="ml-auto size-4 text-faint transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:text-ink"
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Phones and tablets: one card per job. */}
      <ul className="divide-y divide-line lg:hidden" aria-label={label}>
        {jobs.map((job) => {
          const a = job.advance;
          const s = shown(job);
          const [word, tone] = advanceStatusState(a.status);
          return (
            <li key={job.jobId}>
              <a
                href={`/job/?id=${job.jobId}`}
                aria-label={`Open job ${short(job.jobId)}, ${job.price.usdt} USDT, created ${when(job.createdAt)}`}
                className="group block px-4 py-4 transition-colors duration-150 hover:bg-surface focus-visible:-outline-offset-2 sm:px-5"
              >
                <span className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <StatusWord status={job.status} disputed={job.disputed} />
                    <Next job={job} now={now} className="truncate" />
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block" style={jobPriceMorph(job.jobId)}>
                      <Money a={job.price} className="text-[15px]" />
                    </span>
                    <ChevronRight aria-hidden strokeWidth={1.5} className="-mr-1 size-4 text-faint transition-colors duration-150 group-hover:text-ink" />
                  </span>
                </span>
                <span className="mt-2.5 flex min-w-0 items-center gap-2">
                  {showOperator ? <WhoLine p={job.operator} empty={unclaimed(job)} /> : null}
                  {showOperator && showCustomer ? <span className="t-small shrink-0 text-faint">for</span> : null}
                  {showCustomer ? <WhoLine p={job.customer} /> : null}
                </span>
                <span className="mt-2 flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-5 text-faint">
                    <span className="t-mono text-[12px] whitespace-nowrap">{short(job.jobId)}</span>
                    <span aria-hidden>·</span>
                    <span className="truncate">{ago(job.createdAt, now)}</span>
                  </span>
                  {a.status !== "None" ? (
                    <span className="flex shrink-0 items-center gap-2 text-[12px] leading-5 text-faint" title={capTitle(job)}>
                      <span className={tone === "danger" ? "text-danger" : undefined}>{word}</span>
                      {s ? <span className={cn("tnum", s.asked ? "text-faint" : "text-muted")}>{s.amount.usdt}</span> : null}
                      {s ? <ShareBar job={job} className="w-10 max-[359px]:hidden" /> : null}
                    </span>
                  ) : null}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
