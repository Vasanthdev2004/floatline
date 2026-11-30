"use client";

import { Check, CircleSlash, HandCoins } from "lucide-react";
import { Copy, Gate, Money, PageHeader, Panel } from "@/components/ds";
import { sumAmounts, useApi, useNow, type Job, type JobsList } from "@/lib/api";
import { cn } from "@/lib/utils";
import { left, TimeLeft, Who } from "./ReportParts";

// /work: the posted jobs anyone with an Agent ID can take. Each card is what an operator needs to
// decide: the question, what counts as done, the price already in escrow, whether an advance is
// possible, how long is left, and the one sentence to say to their agent. Nothing here signs
// anything: claiming happens in the holder's own wallet, through the skill.

const WHAT = "Posted jobs with the price already in escrow: the brief, its acceptance criteria, the price, the time left to claim and whether an advance is possible.";

function Card({ job, now }: { job: Job; now: number }) {
  const b = job.brief;
  const line = `Claim Floatline job ${job.jobId}`;
  return (
    <Panel as="article" className="card-link flex min-w-0 flex-col p-5 sm:p-6">
      <div className="flex items-start justify-between gap-4">
        <Money a={job.price} size="md" />
        <span className="t-small text-right text-muted">{left(job.deadline, now) || " "}</span>
      </div>
      <TimeLeft from={job.createdAt} to={job.deadline} now={now} className="mt-3" />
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
        <div className="col-span-2">
          <dt className="sr-only">Advance</dt>
          <dd className="t-small flex items-center gap-2 text-muted">
            {job.advanceEligibleCustomer ? (
              <>
                <HandCoins aria-hidden className="size-4 text-accent" /> An advance from the pool is possible on this job
              </>
            ) : (
              <>
                <CircleSlash aria-hidden className="size-4 text-faint" /> No advance on this one: the customer is not approved for advances
              </>
            )}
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

function Summary({ jobs }: { jobs: Job[] }) {
  const escrow = sumAmounts(...jobs.map((j) => j.price));
  const withAdvance = jobs.filter((j) => j.advanceEligibleCustomer).length;
  const cells: [string, React.ReactNode][] = [
    ["Open to claim", <span key="n" className="t-num-md text-ink">{jobs.length}</span>],
    ["Already in escrow", <Money key="m" a={escrow} size="md" />],
    ["Advance possible", <span key="a" className="t-num-md text-ink">{withAdvance}</span>],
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
  const now = useNow(30000);
  return (
    <>
      <PageHeader
        title="Open work"
        lead="Jobs a customer has posted with the price already locked in escrow. Any Agent ID holder can take one through their agent: the first valid claim gets it, and the pool can advance part of the price to pay for data."
      />
      <Gate got={got} what={WHAT} rows={3}>
        {(data) => {
          const open = data.jobs.filter((j) => j.claimable !== false);
          if (!open.length)
            return (
              <Panel className="p-6 md:p-8">
                <p className="t-h3 text-ink">No open work right now.</p>
                <p className="t-body mt-2 max-w-[620px] text-muted">When a customer posts a job it shows here with its brief, until someone claims it or its deadline passes.</p>
              </Panel>
            );
          return (
            <>
              <Summary jobs={open} />
              <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
                {open.map((j) => (
                  <Card key={j.jobId} job={j} now={now} />
                ))}
              </div>
              <p className="t-small mt-8 max-w-[720px] text-faint">
                Claiming takes one transaction from the holder&apos;s own wallet, after their agent has checked the brief against the hash on chain and they have said yes. One Agent ID holds one claimed job at a time.
              </p>
            </>
          );
        }}
      </Gate>
    </>
  );
}
