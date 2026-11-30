"use client";

import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { Hash, Money, PageHeader, Panel } from "@/components/ds";
import { pct, useApi, type FeaturedSettlement, type GateInfo, type Pool, type Reports } from "@/lib/api";
import { cn } from "@/lib/utils";

// /verify: what a reviewer can check without trusting us, one claim at a time. Each check names
// the claim, shows the live value the API reads from the chain where there is one, and links to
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
    <div>
      <dt className="t-micro text-faint">{label}</dt>
      <dd className="mt-1.5 text-ink">{children}</dd>
    </div>
  );
}

export function VerifyView() {
  const pool = useApi<Pool>("/api/pool");
  const gate = useApi<GateInfo>("/api/gate");
  const reports = useApi<Reports>("/api/reports?limit=20");
  const featured = useApi<FeaturedSettlement>("/api/jobs/featured");
  const p = pool?.state === "ok" ? pool.data : null;
  const g = gate?.state === "ok" ? gate.data : null;
  const report = reports?.state === "ok" ? reports.data.reports.find((r) => r.status === "Accepted") ?? reports.data.reports[0] : null;
  const settled = featured?.state === "ok" ? featured.data.job : null;

  return (
    <>
      <PageHeader
        title="Check it yourself"
        lead="Each claim Floatline makes, and where to check it without taking our word for it. Live values are read from the chain by the API; the rest is in the repository."
      />
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <Check
          n={1}
          title="The contracts are the ones described"
          claim="JobVault holds each job's price in escrow; FloatPool lends the advance and is repaid first at settlement. Their source is published on the explorer at deployment. The team's Safe is admin of both, under limits fixed in the bytecode that it cannot raise past."
          state={p ? "live" : "waiting"}
          links={
            <>
              <Go href="/pool/#contracts">Pool page</Go>
              <Go href={file("PERMISSIONS.md")}>PERMISSIONS.md</Go>
            </>
          }
        >
          {p ? (
            <dl className="grid min-w-0 gap-3">
              <Fig label="JobVault">
                <Hash value={p.jobVault.address} href={p.jobVault.url} label="contract" />
              </Fig>
              <Fig label="FloatPool">
                <Hash value={p.floatPool.address} href={p.floatPool.url} label="contract" />
              </Fig>
              <Fig label="Admin on both">
                <Hash value={p.safe.address} href={p.safe.url} label="Safe" />
              </Fig>
            </dl>
          ) : (
            <p className="t-small text-faint">Addresses appear here once the contracts are deployed.</p>
          )}
        </Check>

        <Check
          n={2}
          title="Agent ID holders use it"
          claim="Every Agent ID holder that has sent a transaction to the contracts since the hackathon opened, each linked to the explorer. Team wallets are flagged, not hidden."
          state={g ? "live" : "waiting"}
          links={<Go href="/proof/">Who has used it</Go>}
        >
          {g ? (
            <dl className="grid grid-cols-2 gap-4">
              <Fig label="Holders so far">
                <span className="t-num-md">
                  {g.count} <span className="text-faint">/ {g.target}</span>
                </span>
              </Fig>
              <Fig label="Not team wallets">
                <span className="t-num-md">{g.outsideTeam ?? g.count}</span>
              </Fig>
            </dl>
          ) : (
            <p className="t-small text-faint">The count starts once the contracts are deployed.</p>
          )}
        </Check>

        <Check
          n={3}
          title="A report is the file that was delivered"
          claim="The operator puts the hash of the delivered file on chain. The report page hashes the file in your browser and compares the two, so a changed report shows as changed."
          state={report ? "live" : "waiting"}
          links={<Go href={report ? `/report/?id=${report.jobId}` : "/reports/"}>{report ? "Open the latest report" : "Field reports"}</Go>}
        >
          {report ? (
            <dl className="grid min-w-0 gap-3">
              <Fig label="Question">{report.brief?.title || "Delivered work"}</Fig>
              <Fig label="Delivery hash on chain">
                <Hash value={report.deliveryHash} label="delivery hash" />
              </Fig>
            </dl>
          ) : (
            <p className="t-small text-faint">The first report shows here once one is delivered.</p>
          )}
        </Check>

        <Check
          n={4}
          title="The pool is repaid first"
          claim="When the customer accepts, one transaction pays out of escrow. The pool's repayment is the first transfer in that transaction; the operator gets the rest. The job page lists the transfers in log order."
          state={settled ? "live" : "waiting"}
          links={<Go href={settled ? `/job/?id=${settled.jobId}` : "/jobs/"}>{settled ? "Open the settlement receipt" : "All jobs"}</Go>}
        >
          {settled?.receipt ? (
            <dl className="grid min-w-0 gap-3">
              <Fig label="Job">{settled.brief?.title || settled.title || `#${settled.jobId}`}</Fig>
              <Fig label="Settlement transaction">
                <Hash value={settled.receipt.tx} href={settled.receipt.txUrl} label="transaction" />
              </Fig>
            </dl>
          ) : (
            <p className="t-small text-faint">The first settled job with an advance shows here.</p>
          )}
        </Check>

        <Check
          n={5}
          title="Credit follows the Agent ID"
          claim="Advance rate and limit go up only when a customer accepts a job with an advance of at least 1 USDT, once per customer. A write-off lowers the rate, and the lost amount never returns to the limit. The record is kept against the Agent ID, not the wallet address."
          state={p ? "live" : "waiting"}
          links={
            <>
              <Go href="/credit/">Look up any address</Go>
              <Go href={file("docs/INTEGRATE.md")}>Read it from another contract</Go>
            </>
          }
        >
          {p ? (
            <dl className="grid grid-cols-2 gap-4">
              <Fig label="A new Agent ID starts at">
                {pct(p.floatPool.perId.startingRateBps)} of the price, up to <Money a={p.floatPool.perId.starterLimit} />
              </Fig>
              <Fig label="Each credited job">
                +{pct(p.floatPool.perId.stepBps)} rate, +<Money a={p.floatPool.perId.limitStep} /> limit
              </Fig>
              <Fig label="Each write-off">−{pct(p.floatPool.perId.penaltyBps)} rate, and the loss comes off the limit</Fig>
              <Fig label="Bounds">
                {pct(p.floatPool.perId.floorBps)} to {pct(p.floatPool.perId.capBps)}, limit up to <Money a={p.floatPool.perId.maxLimit} />
              </Fig>
            </dl>
          ) : (
            <p className="t-small text-faint">The contract&apos;s rules show here once it is deployed.</p>
          )}
        </Check>

        <Check
          n={6}
          title="What was tested, with the failures"
          claim="PROVEN.md lists each command that was run with its exit code and what it printed, recorded on 30 November 2026. SECURITY.md lists trust assumptions and known limits. The contracts are not audited."
          state="file"
          links={
            <>
              <Go href={file("PROVEN.md")}>PROVEN.md</Go>
              <Go href={file("SECURITY.md")}>SECURITY.md</Go>
            </>
          }
        >
          <dl className="grid grid-cols-2 gap-4">
            <Fig label="Contract tests">127 passed, 4 fork tests skipped</Fig>
            <Fig label="Line coverage of src/">98.30%</Fig>
            <Fig label="Slither">24 results, none High</Fig>
            <Fig label="BSC fork tests">4 passed at a recent block</Fig>
          </dl>
        </Check>
      </div>
    </>
  );
}
