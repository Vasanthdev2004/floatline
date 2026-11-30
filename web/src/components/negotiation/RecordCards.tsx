"use client";

import type { ReactNode } from "react";
import { pct, type Amount, type CustomerRecord, type JobDetail, type OperatorRecord, type Party, type Rules } from "@/lib/api";
import { LIMITED_BY } from "@/lib/negotiation";
import { Hash } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import { cn } from "@/lib/utils";
import { capWhen, shareOf, shown, type CapWork } from "./amounts";

// The two Agent ID records side by side, operator first (stacked on phones, operator on top). The
// operator's card draws its limit as a bar (released on open jobs, lost for good, left) and works
// out this job's cap in steps, marking the term that binds. Numbers are the chain's, read now.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Who({ p, role, empty }: { p: Party | null; role: "operator" | "customer"; empty?: string }) {
  return (
    <div className="flex items-center gap-3">
      {p ? <Identicon address={p.address} size={36} className="shrink-0 rounded-ctl" /> : <span aria-hidden className="size-9 shrink-0 rounded-ctl border border-dashed border-line-strong" />}
      <div className="min-w-0">
        <p className={cn("truncate text-[15px] font-semibold leading-6", p?.agentId ? "text-ink" : "text-faint")}>{p ? p.agentId || "No Agent ID name" : empty}</p>
        {p ? (
          <div className="-ml-1 flex flex-wrap items-center gap-x-3">
            <Hash value={p.address} href={p.url} label="address" className="pl-1" />
            <a href={`/credit/?address=${p.address}`} className="t-small text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
              Credit
            </a>
          </div>
        ) : null}
      </div>
      <span className="t-micro ml-auto shrink-0 rounded-tag border border-line-strong px-1.5 py-0.5 text-muted">{role}</span>
    </div>
  );
}

function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="tnum text-right text-ink">{children}</dd>
    </>
  );
}

/** The operator's limit as one bar: released to it on open jobs, lost to write-offs for good, and what is left. */
function LimitBar({ r }: { r: OperatorRecord }) {
  const open = shareOf(r.outstanding, r.limit);
  const lost = shareOf(r.lostPrincipal, r.limit);
  const rest = shareOf(r.headroom, r.limit);
  return (
    <div className="mt-5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="t-micro text-faint">Its limit, {shown(r.limit)}</p>
        <p className="t-small text-muted">
          <span className="tnum text-ink">{shown(r.headroom)}</span> left to release
        </p>
      </div>
      <div aria-hidden className="mt-2 flex h-2 overflow-hidden rounded-full bg-bg ring-1 ring-line">
        {open > 0 ? <span className="h-full bg-accent" style={{ width: `${open * 100}%` }} /> : null}
        {lost > 0 ? <span className="h-full bg-danger/70" style={{ width: `${lost * 100}%` }} /> : null}
        {rest > 0 ? <span className="h-full bg-muted/40" style={{ width: `${rest * 100}%` }} /> : null}
      </div>
      <p className="t-small mt-1.5 flex flex-wrap gap-x-4 text-faint">
        <span className="flex items-center gap-1.5">
          <i aria-hidden className="inline-block size-2 rounded-[2px] bg-accent" />
          {shown(r.outstanding)} released, jobs open
        </span>
        <span className="flex items-center gap-1.5">
          <i aria-hidden className="inline-block size-2 rounded-[2px] bg-danger/70" />
          {shown(r.lostPrincipal)} lost for good
        </span>
        <span className="flex items-center gap-1.5">
          <i aria-hidden className="inline-block size-2 rounded-[2px] bg-muted/40" />
          {shown(r.headroom)} left
        </span>
      </p>
    </div>
  );
}

function MathRow({ label, value, binds, total }: { label: ReactNode; value: ReactNode; binds?: boolean; total?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-3", binds || total ? "text-ink" : "text-muted", total && "mt-1.5 border-t border-dashed border-line-strong pt-1.5")}>
      <span className="min-w-0">{label}</span>
      <span className="shrink-0 whitespace-nowrap">
        {binds ? <span className="mr-2 text-[10.5px] uppercase tracking-[0.06em] text-accent">binds</span> : null}
        {value}
      </span>
    </div>
  );
}

/** The cap worked out in steps: price × rate, limit − open − lost, budget; the smallest is the cap. */
function CapMath({ w, price }: { w: CapWork; price: Amount }) {
  const title =
    w.when === "now"
      ? "The cap now, as JobVault reads it"
      : w.when === "release"
        ? "The cap at the release, before the money moved"
        : w.when === "if-funded"
          ? "The cap if the job were funded now"
          : `The cap at ask #${w.askNo}`;
  const headroomLabel = w.sub ? (
    <>
      {shown(w.sub.limit)} limit − {shown(w.sub.open)} open − {shown(w.sub.lost)} lost
    </>
  ) : w.when === "release" || w.when === "ask" ? (
    "what was left of its limit then"
  ) : (
    "what is left of its limit"
  );
  return (
    <div aria-label={`How the cap was worked out, ${capWhen(w)}`} className="t-mono mt-5 border-t border-line pt-3.5 text-[13px] leading-[1.9]">
      <p className="t-micro mb-1 text-faint">{title}</p>
      <MathRow
        label={
          <>
            {shown(price)} price × {pct(w.rateBps)} rate
          </>
        }
        value={shown(w.byRate)}
        binds={w.limitedBy === "rate"}
      />
      <MathRow label={headroomLabel} value={w.headroomAtLeast ? `≥ ${shown(w.headroom)}` : shown(w.headroom)} binds={w.limitedBy === "headroom"} />
      <MathRow label="customer's budget for this job" value={shown(w.budget)} binds={w.limitedBy === "budget"} />
      <MathRow label="cap: the smallest" value={shown(w.cap)} total />
      {w.limitedBy ? <p className="t-small mt-2 font-sans text-faint">Bound by {LIMITED_BY[w.limitedBy].term}.</p> : null}
      {w.headroomAtLeast ? <p className="t-small mt-1 font-sans text-faint">The limit left at that moment is not stored on chain; it was at least the cap.</p> : null}
    </div>
  );
}

function OperatorCard({ job, cap }: { job: JobDetail; cap: CapWork | null }) {
  const r = job.records.operator;
  if (!job.operator) {
    return (
      <article className="rounded-card border border-dashed border-line-strong p-5">
        <Who p={null} role="operator" empty="Not claimed yet" />
        <p className="t-body mt-4 text-muted">
          The holder who claims this can ask the customer for part of the price early, up to the cap its Agent ID record allows; the customer decides.
        </p>
      </article>
    );
  }
  return (
    <article className="min-w-0 rounded-card border border-line bg-raised p-5">
      <Who p={job.operator} role="operator" />
      {r ? (
        <>
          <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-[7px] text-[14px]">
            <Row label="Rate">{pct(r.rateBps)}</Row>
            <Row label="Limit">{shown(r.limit)}</Row>
            <Row label="Credited jobs">
              {r.creditedSettlements}, from {plural(r.creditedFromCustomers, "customer")}
            </Row>
            <Row label="Settled jobs">
              {r.settledJobs}, {r.settledWithRelease} after a release
            </Row>
            <Row label="Write-offs">
              {r.writeOffs} · {shown(r.lostPrincipal)} lost
              {r.penalties ? <span className="block text-[12.5px] text-faint">{plural(r.penalties, "penalty", "penalties")} on the rate</span> : null}
            </Row>
            <Row
              label={
                <span title="Posted jobs it claimed and had not started an hour later, which the customer then refunded in full. Counted from the event index; the rate and limit do not change.">
                  Dropped claims
                </span>
              }
            >
              {r.droppedClaims}
              {r.droppedClaims ? <span className="block text-[12.5px] text-faint">left idle, refunded by the customer</span> : null}
            </Row>
          </dl>
          <LimitBar r={r} />
        </>
      ) : (
        <p className="t-small mt-4 text-faint">The record could not be read just now.</p>
      )}
      {cap ? (
        <CapMath w={cap} price={job.price} />
      ) : (
        <p className="t-small mt-5 border-t border-line pt-3.5 text-faint">No ask was made on this job, so no cap was measured for it.</p>
      )}
    </article>
  );
}

/** Credits granted, as slots: a customer can credit at most this many operators, ever. */
function CreditSlots({ used, of }: { used: number; of: number }) {
  return (
    <span aria-hidden className="ml-2 inline-flex translate-y-[1px] gap-[3px]">
      {Array.from({ length: of }, (_, i) => (
        <i key={i} className={cn("inline-block size-2.5 rounded-[2px]", i < used ? "bg-ink" : "border border-line-strong")} />
      ))}
    </span>
  );
}

function CustomerCard({ job, rules }: { job: JobDetail; rules: Rules | null }) {
  const r: CustomerRecord | null = job.records.customer;
  const max = rules?.perId.maxCreditsGranted ?? null;
  const line = rules?.perId.minCreditPrincipal ?? null;
  return (
    <article className="min-w-0 rounded-card border border-line bg-raised p-5">
      <Who p={job.customer} role="customer" />
      {r ? (
        <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-[7px] text-[14px]">
          <Row label="Jobs funded or posted">{r.jobsFundedOrPosted}</Row>
          <Row label="Accepted · finalized · disputed">
            {r.accepted} · {r.finalized} · {r.disputed}
          </Row>
          <Row label="Refunded">{r.refunded}</Row>
          <Row label="Early releases given">
            {r.releasesGranted}
            {r.releasesGranted ? <span className="text-faint">, {shown(r.releasedTotal)} in all</span> : null}
          </Row>
          <Row label="Asks declined">{r.declines}</Row>
          <Row label="Credits granted">
            {max !== null ? `${r.creditsGranted} of ${max}` : r.creditsGranted}
            {max !== null ? <CreditSlots used={Math.min(r.creditsGranted, max)} of={max} /> : null}
          </Row>
          <Row label="Write-offs on its side">
            {r.writeOffs} · {shown(r.lostPrincipal)}
          </Row>
        </dl>
      ) : (
        <p className="t-small mt-4 text-faint">The record could not be read just now.</p>
      )}
      {max !== null && line ? (
        <div className="t-small mt-5 space-y-1 border-t border-line pt-3.5 text-muted">
          <p>A customer can credit at most {max} operators, ever.</p>
          <p>A credit needs the customer&apos;s own acceptance and a release of {shown(line)} or more.</p>
          {rules?.perId.pairCreditCap === 1 ? <p className="text-faint">Each pair of Agent IDs gets one credit at most.</p> : null}
        </div>
      ) : null}
    </article>
  );
}

export function RecordCards({ job, cap, rules }: { job: JobDetail; cap: CapWork | null; rules: Rules | null }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <OperatorCard job={job} cap={cap} />
      <CustomerCard job={job} rules={rules} />
    </div>
  );
}
