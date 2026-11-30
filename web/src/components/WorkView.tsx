"use client";

import { Check, CircleSlash, HandCoins } from "lucide-react";
import { Chip, Copy, Gate, Money, PageHeader, Panel } from "@/components/ds";
import { sumAmounts, useApi, useNow, type Job, type JobsList, type Pool } from "@/lib/api";
import { cn } from "@/lib/utils";
import { TimeLeft, Who } from "./ReportParts";

// /work: the posted jobs anyone with an Agent ID can take. Each card is what an operator needs to
// decide: the question, what counts as done, the price already in escrow, whether an advance is
// possible, how long is left to deliver before a refund is possible, and the one sentence to say to
// their agent. Nothing here signs anything: claiming happens in the holder's own wallet, through the skill.

const WHAT = "Posted jobs with the price already in escrow: the brief, its acceptance criteria, the price, the time left to deliver before a refund is possible and whether an advance is possible.";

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

const wei = (a: { wei: string } | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/**
 * Whether whoever claims a posted job could draw an advance on it, by FloatPool's rules: the pool is
 * lending (not paused), claims are open (JobVault not paused), the customer is approved for advances,
 * and the operating budget reaches the smallest advance, since an advance is never more than the
 * budget. Null when that cannot be said yet: the pool's state is still loading, or the customer's
 * approval could not be read. The operator's own limit and the pool's caps still apply at the draw.
 */
export function advanceOn(job: Job, pool: Pool | null): { possible: boolean; text: string } | null {
  const budget = wei(job.budget);
  if (job.advanceEligibleCustomer === false) return { possible: false, text: "No advance on this one: the customer is not approved for advances" };
  if (budget === 0n) return { possible: false, text: "No advance on this one: its operating budget is zero" };
  if (!pool) return null;
  if (pool.floatPool.paused) return { possible: false, text: "No advance right now: the pool is paused" };
  if (pool.jobVault.paused) return { possible: false, text: "No advance right now: claims are paused" };
  const min = pool.floatPool.perId.minAdvance;
  if (budget < wei(min)) return { possible: false, text: `No advance on this one: its operating budget is under the ${min.usdt} USDT smallest advance` };
  if (job.advanceEligibleCustomer !== true) return null;
  return { possible: true, text: "An advance from the pool is possible on this job" };
}

function Card({ job, now, pool }: { job: Job; now: number; pool: Pool | null }) {
  const b = job.brief;
  const line = `Claim Floatline job ${job.jobId}`;
  const clock = deliverClock(job.deadline, now);
  const adv = advanceOn(job, pool);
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
        <div>
          <dt className="t-micro text-faint">Data budget</dt>
          <dd className="t-small mt-1.5">
            <Money a={job.budget} />
          </dd>
        </div>
        {adv ? (
          <div className="col-span-2">
            <dt className="sr-only">Advance</dt>
            <dd className="t-small flex items-start gap-2 text-muted">
              {adv.possible ? (
                <HandCoins aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />
              ) : (
                <CircleSlash aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
              )}
              <span>{adv.text}</span>
            </dd>
          </div>
        ) : null}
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

function Summary({ jobs, pool }: { jobs: Job[]; pool: Pool | null }) {
  const escrow = sumAmounts(...jobs.map((j) => j.price));
  // counted only once the pool's state is known: before that no job can be said to allow one
  const withAdvance = pool ? jobs.filter((j) => advanceOn(j, pool)?.possible).length : null;
  const cells: [string, React.ReactNode][] = [
    ["Open to claim", <span key="n" className="t-num-md text-ink">{jobs.length}</span>],
    ["Already in escrow", <Money key="m" a={escrow} size="md" />],
    ["Advance possible", withAdvance === null ? <span key="a" className="t-num-md text-faint">–</span> : <span key="a" className="t-num-md text-ink">{withAdvance}</span>],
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
  // the pool's pause and its smallest advance decide whether any advance is possible
  const poolGot = useApi<Pool>("/api/pool", 60000);
  const pool = poolGot?.state === "ok" ? poolGot.data : null;
  const now = useNow(30000);
  return (
    <>
      <PageHeader
        title="Open work"
        lead="Jobs a customer has posted with the price already locked in escrow. Any Agent ID holder can take one through their agent: the first valid claim gets it, and on some jobs the pool can advance part of the price to pay for data."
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
              <Summary jobs={open} pool={pool} />
              {pool?.jobVault.paused ? (
                <p className="t-small mt-5 flex max-w-[720px] items-start gap-2 text-muted">
                  <CircleSlash aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
                  <span>Claims are paused: JobVault is paused, so no job here can be claimed right now. Each price stays in escrow, and its customer can still withdraw it.</span>
                </p>
              ) : null}
              <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
                {open.map((j) => (
                  <Card key={j.jobId} job={j} now={now} pool={pool} />
                ))}
              </div>
              <p className="t-small mt-8 max-w-[720px] text-faint">
                Claiming takes one transaction from the holder&apos;s own wallet, after their agent has checked the brief against the hash on chain and they have said yes. One Agent ID holds one claimed job at a time. Each job has one deadline: it is the last moment to claim, and from then on the customer can take a refund of work not yet delivered. Claiming does not move it.
              </p>
            </>
          );
        }}
      </Gate>
    </>
  );
}
