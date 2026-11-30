"use client";

import { Check, CircleSlash, HandCoins } from "lucide-react";
import { Chip, Copy, Gate, Money, PageHeader, Panel } from "@/components/ds";
import { share, sumAmounts, useApi, useNow, type Amount, type Job, type JobsList, type Rules } from "@/lib/api";
import { cn } from "@/lib/utils";
import { TimeLeft, Who } from "./ReportParts";
import { ClaimClock, PostingAdvice, span } from "./ClaimClock";

// /work: the posted jobs anyone with an Agent ID can take. Each card is what an operator needs to
// decide: the question, what counts as done, the price already in escrow, the budget (the most any
// early payment on the job can be), how long is left to deliver before a refund is possible, and the
// one sentence to say to their agent. Nothing here signs anything: claiming happens in the holder's
// own wallet, through the skill.

const WHAT =
  "Posted jobs with the price already in escrow: the brief, its acceptance criteria, the price, the budget and the time left to deliver before a refund is possible.";

/** What the claimer of a posted job can do about an early payment (spec 13, website). */
export const ADVANCE_LINE =
  "The holder who claims this can ask the customer for part of the price early, up to the cap its Agent ID record allows; the customer decides.";

// JobVault keeps one clock per job: its deadline is the last moment a posted job can be claimed and
// the moment its customer (or the team's Safe) can refund work that is not delivered yet. Claiming
// does not restart it, so a late claim gets only what is left. Under 12 hours is short.
const SHORT_MS = 12 * 3600 * 1000;

/** "1d 21h", "5h 20m", "40m": a time still to run, rounded down. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? (h ? `${d}d ${h}h` : `${d}d`) : h ? (m ? `${h}h ${m}m` : `${h}h`) : `${Math.max(1, m)}m`;
}

export type Clock = { left: string; short: boolean; passed: boolean };

/** Time left to deliver before a refund is possible. Null before the clock starts. */
export function deliverClock(deadline: string, now: number): Clock | null {
  const due = Date.parse(deadline);
  if (!now || !Number.isFinite(due)) return null;
  const ms = due - now;
  if (ms <= 0) return { left: "", short: true, passed: true };
  return { left: duration(ms), short: ms < SHORT_MS, passed: false };
}

const wei = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/**
 * The cap on any early payment is min(price × rate, headroom, budget), so the budget is the most it
 * can be on this job, whoever claims it. A budget under the smallest ask (JobVault's MIN_ADVANCE)
 * means no ask is possible at all. `minAdvance` is null until the rules are read.
 */
function budgetBlocks(job: Job, minAdvance: Amount | null): string | null {
  const budget = wei(job.budget);
  if (budget === 0n) return "Its budget is zero, so nothing can be released early on this job.";
  if (minAdvance && budget < wei(minAdvance)) return `Its budget is under the ${minAdvance.usdt} USDT smallest ask, so nothing can be released early on this job.`;
  return null;
}

/** The budget as a share of the price: the most any early payment on this job can reach. */
function BudgetBar({ job }: { job: Job }) {
  const part = share(job.budget, job.price);
  return (
    <span
      role="img"
      aria-label={`Budget ${job.budget.usdt} USDT of a ${job.price.usdt} USDT price.`}
      className="relative mt-2 block h-1.5 w-full overflow-hidden rounded-full bg-raised-2"
    >
      <span className="absolute inset-y-0 left-0 rounded-full bg-accent/70" style={{ width: `${(part * 100).toFixed(1)}%` }} />
    </span>
  );
}

function Card({ job, now, minAdvance }: { job: Job; now: number; minAdvance: Amount | null }) {
  const b = job.brief;
  const line = `Claim Floatline job ${job.jobId}`;
  const clock = deliverClock(job.deadline, now);
  const blocked = budgetBlocks(job, minAdvance);
  const whole = wei(job.budget) >= wei(job.price);
  return (
    <Panel as="article" className="card-link flex min-w-0 flex-col p-5 sm:p-6">
      <div className="flex min-h-6 items-start justify-between gap-4">
        <Money a={job.price} size="md" />
        {clock?.short ? <Chip tone="danger">Short on time</Chip> : null}
      </div>
      <TimeLeft from={job.createdAt} to={job.deadline} now={now} className="mt-3" />
      <p className="t-small mt-2 text-muted">
        {clock && !clock.passed ? (
          <>
            <span className={cn("tnum font-medium", clock.short ? "text-danger" : "text-ink")}>{clock.left}</span> to deliver before a refund is possible. Claiming does not restart the clock.
          </>
        ) : clock ? (
          "Past the deadline: it can no longer be claimed."
        ) : (
          " "
        )}
      </p>
      <h2 className="mt-5 font-display text-[22px] leading-[1.25] tracking-[-0.01em] text-ink">
        <a href={`/job/?id=${job.jobId}`} className="hover:underline hover:decoration-line-strong hover:underline-offset-4">
          {b?.title || "Untitled job"}
        </a>
      </h2>
      {b?.deliverable ? <p className="t-small mt-2 line-clamp-3 text-muted">{b.deliverable}</p> : null}
      {b?.acceptanceCriteria.length ? (
        <ul className="mt-4 space-y-1.5">
          {b.acceptanceCriteria.slice(0, 3).map((c, i) => (
            <li key={i} className="t-small flex gap-2 text-muted">
              <Check aria-hidden className="mt-1 size-3.5 shrink-0 text-faint" />
              <span>{c}</span>
            </li>
          ))}
          {b.acceptanceCriteria.length > 3 ? <li className="t-small pl-5.5 text-faint">and {b.acceptanceCriteria.length - 3} more</li> : null}
        </ul>
      ) : (
        <p className="t-small mt-3 text-faint">The brief is not published yet; its hash is on chain.</p>
      )}
      <dl className="mt-5 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4">
        <div className="min-w-0">
          <dt className="t-micro text-faint">Posted by</dt>
          <dd className="t-small mt-1.5">
            <Who p={job.customer} size={18} />
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="t-micro text-faint">Budget</dt>
          <dd className="t-small mt-1.5">
            <Money a={job.budget} />
            <span className="text-faint">{whole ? ", all of it" : ` of ${job.price.usdt}`}</span>
            <BudgetBar job={job} />
          </dd>
        </div>
        <div className="col-span-2">
          <dt className="sr-only">Early payment</dt>
          <dd className="t-small flex items-start gap-2 text-muted">
            {blocked ? (
              <CircleSlash aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
            ) : (
              <HandCoins aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />
            )}
            <span>
              {blocked ?? (
                <>
                  {ADVANCE_LINE} It can never be more than the budget.
                </>
              )}
            </span>
          </dd>
        </div>
      </dl>
      <div className="mt-5 rounded-ctl border border-line bg-raised/60 p-3">
        <p className="t-micro text-faint">Say to your agent</p>
        <div className="mt-1.5 flex items-center gap-2">
          <code className="t-mono min-w-0 flex-1 truncate text-[12.5px] text-ink" title={line}>
            Claim Floatline job {job.jobId.slice(0, 10)}…{job.jobId.slice(-6)}
          </code>
          <Copy text={line} label="Copy the line" />
        </div>
      </div>
    </Panel>
  );
}

function Summary({ jobs, now }: { jobs: Job[]; now: number }) {
  const escrow = sumAmounts(...jobs.map((j) => j.price));
  // counted only once the clock has started: before that no job can be said to be short on time
  const short = now ? jobs.filter((j) => deliverClock(j.deadline, now)?.short).length : null;
  const cells: [string, React.ReactNode][] = [
    ["Open to claim", <span key="n" className="t-num-md text-ink">{jobs.length}</span>],
    ["Already in escrow", <Money key="m" a={escrow} size="md" />],
    ["Under 12h left", short === null ? <span key="s" className="t-num-md text-faint">–</span> : <span key="s" className="t-num-md text-ink">{short}</span>],
  ];
  return (
    <dl className="grid grid-cols-3 gap-4 border-y border-line py-5">
      {cells.map(([label, v], i) => (
        <div key={label} className={cn(i > 0 && "border-l border-line pl-4")}>
          <dt className="t-micro text-faint">{label}</dt>
          <dd className="mt-2">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function WorkView() {
  const got = useApi<JobsList>("/api/jobs?status=posted&limit=200", 15000);
  // JobVault's pause and its smallest ask: whether claims are open, and whether a budget can carry an ask
  const rulesGot = useApi<Rules>("/api/rules", 60000);
  const rules = rulesGot?.state === "ok" ? rulesGot.data : null;
  const now = useNow(30000);
  return (
    <>
      <PageHeader
        title="Open work"
        lead="Jobs a customer has posted with the price already locked in escrow. Any Agent ID holder can take one through their agent: the first valid claim gets it. The holder who claims one can ask the customer for part of the price early; the customer decides."
      />
      <Gate got={got} what={WHAT} rows={3}>
        {(data) => {
          // the API marks a job unclaimable at its deadline; the clock here drops one that passes between reads
          const open = data.jobs.filter((j) => j.claimable !== false && !deliverClock(j.deadline, now)?.passed);
          if (!open.length)
            return (
              <Panel className="p-6 md:p-8">
                <p className="t-h3 text-ink">No open work right now.</p>
                <p className="t-body mt-2 max-w-[620px] text-muted">When a customer posts a job it shows here with its brief, until someone claims it or its deadline passes.</p>
              </Panel>
            );
          return (
            <>
              <Summary jobs={open} now={now} />
              {rules?.jobVault.paused ? (
                <p className="t-small mt-5 flex max-w-[720px] items-start gap-2 text-muted">
                  <CircleSlash aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
                  <span>Claims are paused: JobVault is paused, so no job here can be claimed right now. Each price stays in escrow, and its customer can still withdraw it.</span>
                </p>
              ) : null}
              <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
                {open.map((j) => (
                  <Card key={j.jobId} job={j} now={now} minAdvance={rules?.perId.minAdvance ?? null} />
                ))}
              </div>
              <div className="mt-8 grid max-w-[720px] gap-3">
                <p className="t-small text-faint">
                  Claiming takes one transaction from the holder&apos;s own wallet, after their agent has checked the brief against the hash on chain and they have said yes. One Agent ID holds one claimed job at a time, and should start work within {span(rules?.jobVault.claimStartGraceSeconds ?? 3600)} of claiming. Each job has one deadline: it is the last moment to claim, and from then on the customer can take a refund of work not yet delivered. Claiming does not move it.
                </p>
                <p className="t-small text-faint">
                  An early payment is part of the customer&apos;s own escrowed price, paid before delivery. If the work is not delivered, the customer can get back only what is still in escrow; the released amount is written off against the holder&apos;s Agent ID, and nobody reimburses the customer. An Agent ID is not collateral, and nothing guarantees the work. Floatline charges no protocol fee; each user pays BSC network gas.
                </p>
              </div>
            </>
          );
        }}
      </Gate>
      <ClaimRules rules={rules} />
    </>
  );
}

/** How a claimed posted job runs, and what a customer who posts one should do: shown with or without open work. */
function ClaimRules({ rules }: { rules: Rules | null }) {
  const v = rules?.jobVault;
  const grace = v?.claimStartGraceSeconds ?? 3600;
  const review = v?.reviewPeriodSeconds ?? 259200;
  return (
    <section aria-labelledby="claim-rules-h" className="mt-16 md:mt-20">
      <div className="max-w-[720px]">
        <p className="t-micro text-faint">Posting or claiming a job</p>
        <h2 id="claim-rules-h" className="t-h3 mt-2 text-ink">
          One clock from the claim
        </h2>
        <p className="t-body mt-2 text-muted">
          A claim does not move the deadline, and it does not expire. The operator should start work within {span(grace)}: from then on, while work has not started and nothing is
          released, the customer can refund the full price.{" "}
          <a href="/rules/#claims" className="text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:decoration-ink">
            The rules in full
          </a>
        </p>
      </div>
      <Panel className="mt-8 p-6 md:p-8">
        <ClaimClock grace={grace} review={review} deadlines={v?.deadlineDelaySeconds} />
        <div className="mt-8 grid gap-6 border-t border-line pt-6 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <h3 className="t-body font-medium text-ink">If you post a job</h3>
            <p className="t-small mt-1 text-muted">Once the operator starts work, the idle-claim refund is gone and the escrow stays until delivery or the deadline.</p>
          </div>
          <PostingAdvice grace={grace} review={review} className="md:grid-cols-3 lg:col-span-8" />
        </div>
      </Panel>
    </section>
  );
}
