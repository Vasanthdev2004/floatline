"use client";

import type { ReactNode } from "react";
import { ArrowUpRight, KeyRound, Lock } from "lucide-react";
import { Hash, Money, PageHeader, Panel } from "@/components/ds";
import { pct, share, useApi, type FeaturedSettlement, type GateInfo, type Reports, type Rules } from "@/lib/api";
import { cn } from "@/lib/utils";

// /verify: what a reviewer can check without trusting us, one claim at a time. Each check names
// the claim, draws the live value the API reads from the chain where there is one, and links to
// where it can be checked by hand. The test figures are the ones recorded in PROVEN.md, with the
// date they were run, and link to it.

const REPO_URL = (process.env.NEXT_PUBLIC_REPO_URL || "").trim().replace(/\/$/, "");
const file = (path: string) => (REPO_URL ? `${REPO_URL}/blob/main/${path}` : null);

type State = "live" | "waiting" | "file";

function Badge({ state }: { state: State }) {
  const label = state === "live" ? "Live from the chain" : state === "waiting" ? "Waiting for mainnet" : "In the repository";
  return (
    <span className="t-micro inline-flex items-center gap-2 text-faint">
      <span aria-hidden className={cn("size-1.5 rounded-full", state === "live" ? "bg-accent" : state === "waiting" ? "border border-line-strong" : "bg-faint")} />
      {label}
    </span>
  );
}

function Go({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return null;
  const ext = href.startsWith("http");
  return (
    <a
      href={href}
      {...(ext ? { target: "_blank", rel: "noreferrer" } : {})}
      className="t-small inline-flex items-center gap-1 text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:decoration-ink"
    >
      {children}
      {ext ? <ArrowUpRight aria-hidden className="size-3.5" /> : <span aria-hidden>→</span>}
    </a>
  );
}

function Check({ n, title, claim, state, children, links }: { n: number; title: string; claim: string; state: State; children?: ReactNode; links: ReactNode }) {
  return (
    <Panel as="article" className="flex flex-col p-5 sm:p-7">
      <div className="flex items-start justify-between gap-4">
        <span className="t-mono text-faint">{String(n).padStart(2, "0")}</span>
        <Badge state={state} />
      </div>
      <h2 className="t-h3 mt-5 text-ink">{title}</h2>
      <p className="t-body mt-2 text-muted">{claim}</p>
      {children ? <div className="mt-5 border-t border-line pt-5">{children}</div> : null}
      <div className="mt-auto flex flex-wrap gap-x-5 gap-y-2 pt-6">{links}</div>
    </Panel>
  );
}

function Fig({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="t-micro text-faint">{label}</dt>
      <dd className="mt-1.5 text-ink">{children}</dd>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="t-small text-faint">{children}</p>;
}

/** The admin above the one contract: who can do what is drawn as who sits where. */
function ContractMap({ r }: { r: Rules }) {
  const v = r.jobVault;
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-3 rounded-ctl border border-line px-3 py-2.5">
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-tag bg-raised text-muted">
          <KeyRound strokeWidth={1.75} className="size-3.5" />
        </span>
        <span className="t-small min-w-0 flex-1 text-muted">Admin, the team&apos;s Safe</span>
        <Hash value={r.safe.address} href={r.safe.url} label="Safe address" />
      </div>
      <div aria-hidden className="ml-[26px] h-3 w-px bg-line-strong" />
      <div className="flex items-center gap-3 rounded-ctl border border-line-strong bg-raised/40 px-3 py-2.5">
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-tag bg-accent text-accent-ink">
          <Lock strokeWidth={1.75} className="size-3.5" />
        </span>
        <span className="t-small min-w-0 flex-1 text-ink">JobVault</span>
        <Hash value={v.address} href={v.url} label="JobVault address" />
      </div>
      <p className="t-small text-faint">
        New jobs <span className={v.paused ? "text-danger" : "text-ink"}>{v.paused ? "paused" : "open"}</span> · a job costs <Money a={v.jobPrice.min} unit={null} tone="muted" />{" "}
        to <Money a={v.jobPrice.max} tone="muted" />, ceiling <Money a={v.jobPrice.hardCeiling} unit={null} tone="muted" />
      </p>
    </div>
  );
}

/** Distinct holders against the target, with the target marked. */
function Progress({ g }: { g: GateInfo }) {
  const k = g.target > 0 ? Math.min(1, g.count / g.target) : 0;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="t-num-md text-ink">
          {g.count} <span className="text-faint">/ {g.target}</span>
        </span>
        <span className="t-small text-faint">{g.reached ? "Target reached" : `${Math.max(0, g.target - g.count)} to go`}</span>
      </div>
      <div role="img" aria-label={`${g.count} of ${g.target} Agent ID holders`} className="mt-3 h-2.5 overflow-hidden rounded-full bg-raised">
        <div className="bar-grow h-full rounded-full bg-accent" style={{ width: `max(6px, ${(k * 100).toFixed(2)}%)` }} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-4">
        <Fig label="Not team wallets">
          <span className="tnum">{g.outsideTeam}</span>
        </Fig>
        <Fig label="Through another contract">
          <span className="tnum">{g.indirectCalls}</span> <span className="text-faint">not counted</span>
        </Fig>
      </dl>
    </div>
  );
}

/** The 32 bytes of a hash as a strip of cells, each as bright as its byte: the hash itself, drawn. */
function HashStrip({ hash }: { hash: string }) {
  const bytes = (hash.replace(/^0x/, "").match(/.{2}/g) ?? []).map((b) => parseInt(b, 16));
  return (
    <div aria-hidden className="grid grid-cols-[repeat(32,minmax(0,1fr))] gap-px overflow-hidden rounded-tag">
      {bytes.map((b, i) => (
        <span key={i} className="h-5 bg-accent" style={{ opacity: 0.12 + (b / 255) * 0.88 }} />
      ))}
    </div>
  );
}

/** Where a settled job's price went: released early in the customer's own transaction, then the rest at settlement. */
function Receipt({ job }: { job: NonNullable<FeaturedSettlement["job"]> }) {
  const s = job.settlement;
  if (!s) return null;
  const k = share(s.releasedEarly, job.price);
  const steps = job.receipt?.steps ?? [];
  const release = steps.find((x) => x.kind === "release");
  const settle = steps.find((x) => x.kind === "settlement");
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="t-small min-w-0 truncate text-muted">{job.brief?.title || job.title || "A settled job"}</span>
        <Money a={job.price} />
      </div>
      <div
        role="img"
        aria-label={`${s.releasedEarly.usdt} USDT released early by the customer, then ${s.operatorNet.usdt} USDT paid at settlement: ${job.price.usdt} USDT in all`}
        className="bar-grow mt-3 flex h-3 gap-0.5 overflow-hidden rounded-full"
      >
        {k > 0 ? <span className="h-full bg-accent" style={{ flexGrow: k, flexBasis: 0, minWidth: 4 }} /> : null}
        <span className="h-full bg-raised-2" style={{ flexGrow: 1 - k, flexBasis: 0, minWidth: 4 }} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-4">
        <Fig label="1 · Released early">
          <Money a={s.releasedEarly} />
          {release ? <Hash value={release.tx} href={release.txUrl} label="release transaction" className="mt-1 flex" /> : null}
        </Fig>
        <Fig label="2 · At settlement">
          <Money a={s.operatorNet} />
          {settle ? <Hash value={settle.tx} href={settle.txUrl} label="settlement transaction" className="mt-1 flex" /> : null}
        </Fig>
      </dl>
    </div>
  );
}

/** The rate after 0 to 10 credited settlements, worked from the live constants: one column per step. */
function RateSteps({ r }: { r: Rules }) {
  const p = r.perId;
  const xs = Array.from({ length: 11 }, (_, i) => Math.min(p.capBps, p.startingRateBps + p.stepBps * i));
  return (
    <div>
      <div role="img" aria-label={`The rate after 0 to 10 credited settlements: from ${pct(xs[0])} up to ${pct(xs[10])}`} className="flex h-16 items-end gap-1">
        {xs.map((bps, i) => (
          <span key={i} className="bar-grow flex-1 rounded-t-[3px] bg-accent" style={{ height: `${(bps / 10000) * 100}%`, opacity: bps >= p.capBps ? 1 : 0.55 + (i / 10) * 0.45 }} />
        ))}
      </div>
      <div aria-hidden className="t-small tnum mt-1.5 flex justify-between text-faint">
        <span>0 credits · {pct(xs[0])}</span>
        <span>10 · {pct(xs[10])}</span>
      </div>
    </div>
  );
}

/** One recorded figure as a labelled bar: the filled part in ink, the rest hatched or empty. */
function Meter({ label, value, k, rest, note }: { label: string; value: string; k: number; rest: "hatch" | "empty"; note: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="t-micro text-faint">{label}</span>
        <span className="t-small tnum text-ink">{value}</span>
      </div>
      <div role="img" aria-label={`${label}: ${value}. ${note}`} className="bar-grow mt-2 flex h-2.5 gap-0.5 overflow-hidden rounded-full">
        <span className="h-full bg-ink/80" style={{ flexGrow: k, flexBasis: 0 }} />
        <span className={cn("h-full", rest === "hatch" ? "calc-ceiling" : "bg-raised")} style={{ flexGrow: 1 - k, flexBasis: 0, minWidth: 6 }} />
      </div>
      <p className="t-small mt-1.5 text-faint">{note}</p>
    </div>
  );
}

const points = (bps: number) => `${bps / 100} points`;

export function VerifyView() {
  const rules = useApi<Rules>("/api/rules");
  const gate = useApi<GateInfo>("/api/gate");
  const reports = useApi<Reports>("/api/reports?limit=20");
  const featured = useApi<FeaturedSettlement>("/api/jobs/featured");
  const r = rules?.state === "ok" ? rules.data : null;
  const g = gate?.state === "ok" ? gate.data : null;
  const report = reports?.state === "ok" ? reports.data.reports.find((x) => x.status === "Accepted") ?? reports.data.reports[0] : null;
  const settled = featured?.state === "ok" ? featured.data.job : null;
  const withRelease = settled?.settlement && BigInt(settled.settlement.releasedEarly.wei || "0") > 0n ? settled : null;

  return (
    <>
      <PageHeader
        title="Check it yourself"
        lead="Each claim Floatline makes, and where to check it without taking our word for it. Live values are read from the chain by the API; the rest is in the repository."
      />
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <Check
          n={1}
          title="One contract holds every job"
          claim="JobVault holds each job's price in escrow and enforces every cap on early payments. There is no other Floatline contract. Its source is published on the explorer at deployment. The team's Safe is its admin, under limits fixed in the bytecode."
          state={r ? "live" : "waiting"}
          links={
            <>
              <Go href="/rules/#contracts">Addresses and rules</Go>
              <Go href={file("PERMISSIONS.md")}>PERMISSIONS.md</Go>
            </>
          }
        >
          {r ? <ContractMap r={r} /> : <Note>The address appears here once JobVault is deployed.</Note>}
        </Check>

        <Check
          n={2}
          title="Agent ID holders use it"
          claim="A wallet counts once JobVault itself checked its Agent ID: a transaction it sent straight to JobVault that creates, posts, funds or claims a job, asks for an early payment or releases one. Calls through another contract do not count. Team wallets are flagged, not hidden."
          state={g ? "live" : "waiting"}
          links={<Go href="/proof/">Who has used it</Go>}
        >
          {g ? <Progress g={g} /> : <Note>The count starts once JobVault is deployed.</Note>}
        </Check>

        <Check
          n={3}
          title="A report is the file that was delivered"
          claim="The operator puts the hash of the delivered file on chain. The report page hashes the file in your browser and compares the two, so a changed report shows as changed."
          state={report ? "live" : "waiting"}
          links={<Go href={report ? `/report/?id=${report.jobId}` : "/reports/"}>{report ? "Open the latest report" : "Field reports"}</Go>}
        >
          {report && report.deliveryHash ? (
            <dl className="grid min-w-0 gap-3">
              <Fig label="Question">{report.brief?.title || "Delivered work"}</Fig>
              <Fig label="Delivery hash on chain">
                <HashStrip hash={report.deliveryHash} />
                <Hash value={report.deliveryHash} label="delivery hash" className="mt-2 flex" />
              </Fig>
            </dl>
          ) : (
            <Note>The first report shows here once one is delivered.</Note>
          )}
        </Check>

        <Check
          n={4}
          title="An early payment is the customer's own escrow"
          claim="Only the customer can release part of the price early, in its own transaction, and never more than the cap the operator's Agent ID record allows. At settlement the operator gets the rest. The two transfers add up to the price."
          state={withRelease ? "live" : "waiting"}
          links={<Go href={withRelease ? `/job/?id=${withRelease.jobId}` : "/jobs/"}>{withRelease ? "Open the receipt" : "All jobs"}</Go>}
        >
          {withRelease ? <Receipt job={withRelease} /> : <Note>The first settled job with an early release shows here.</Note>}
        </Check>

        <Check
          n={5}
          title="Credit follows the Agent ID"
          claim="The rate and the limit go up only when a customer accepts a job itself after releasing at least 1 USDT early, once per pair and at most 3 times per customer. A write-off of 1 USDT or more cuts the rate, and every write-off comes off the limit for good. The record is kept against the Agent ID, not the wallet."
          state={r ? "live" : "waiting"}
          links={
            <>
              <Go href="/rules/#record">The rules, drawn</Go>
              <Go href="/credit/">Look up any address</Go>
              <Go href={file("docs/INTEGRATE.md")}>Read it from another contract</Go>
            </>
          }
        >
          {r ? (
            <div className="grid gap-5">
              <RateSteps r={r} />
              <dl className="grid grid-cols-2 gap-4">
                <Fig label="A new Agent ID">
                  {pct(r.perId.startingRateBps)} of the price, up to <Money a={r.perId.starterLimit} />
                </Fig>
                <Fig label="Each credit">
                  +{points(r.perId.stepBps)} of rate, +<Money a={r.perId.limitStep} /> of limit
                </Fig>
                <Fig label="Each penalty">−{points(r.perId.penaltyBps)} of rate, never below {pct(r.perId.floorBps)}</Fig>
                <Fig label="Each job">
                  {r.negotiation.maxAsks} asks, {r.negotiation.releasesPerJob} release, at least {pct(r.negotiation.minReleaseBps)} of the ask
                </Fig>
              </dl>
            </div>
          ) : (
            <Note>The contract&apos;s rules show here once it is deployed.</Note>
          )}
        </Check>

        <Check
          n={6}
          title="What was tested, with the failures"
          claim="Not audited by a third party. The contract was tested and reviewed before launch. PROVEN.md lists each command that was run with its exit code and what it printed; SECURITY.md lists trust assumptions and known limits. Tests and reviews can miss bugs."
          state="file"
          links={
            <>
              <Go href={file("PROVEN.md")}>PROVEN.md</Go>
              <Go href={file("SECURITY.md")}>SECURITY.md</Go>
            </>
          }
        >
          <div className="grid gap-5">
            <Meter label="Contract tests" value="209 of 213 passed" k={209 / 213} rest="hatch" note="0 failed. The 4 skipped are the BSC fork tests, which need an RPC." />
            <Meter label="Line coverage of src/" value="99.10%" k={0.991} rest="empty" note="442 of 446 lines. JobVault.sol: 419 of 419." />
          </div>
          <dl className="mt-5 grid grid-cols-2 gap-4">
            <Fig label="BSC fork tests">4 passed against the real registry and USDT</Fig>
            <Fig label="Slither">17 results, none High</Fig>
            <Fig label="Invariant tests">1,000 random runs of 200 calls on each of two setups, 0 failures</Fig>
            <Fig label="Fuzz tests">20,000 runs each</Fig>
            <Fig label="Deploy rehearsal">68 of 68 checks on a fork of BSC mainnet</Fig>
            <Fig label="Code review">Several rounds by AI reviewers that did not write the code</Fig>
          </dl>
        </Check>
      </div>
    </>
  );
}
