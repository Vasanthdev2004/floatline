"use client";

import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Button, Chip, Gate, Hash, Money, PageHeader, Panel, StatusChip } from "@/components/ds";
import { API_URL, isJobId, pct, readSubject, sumAmounts, useApi, useDocument, when, whenParts, type JobDetail, type ReceiptStep } from "@/lib/api";
import { DocText, HashCheck } from "./DocText";
import { MoneyBar, Who } from "./ReportParts";

// /report/?id=0x…: one Field Report, set for reading. The question is the headline; the delivered
// file is the body, hashed in the browser against the job's delivery hash; the rail holds the brief
// (what counted as done), the money (anything the customer released early, then the settlement or
// refund, adding up to the price) and how the analyst's rate moved.

const BACK = { href: "/reports/", label: "All reports" };
const WHAT = "The question, the delivered report checked against its hash on chain, the brief it answered, where the price went and the analyst's credit change.";

const STEP_WORD: Record<ReceiptStep["kind"], string> = { release: "Released early", settlement: "Settlement", refund: "Refund" };

/** The receipt in steps: the release transaction (if any), then the settlement or refund, and their total. */
function Steps({ job }: { job: JobDetail }) {
  const steps = job.receipt?.steps ?? [];
  if (!steps.length) return null;
  return (
    <div className="mt-5 border-t border-line pt-4">
      <h3 className="t-micro text-faint">Paid out of escrow</h3>
      <ol className="t-small mt-2">
        {steps.map((s) => {
          const out = sumAmounts(...s.transfers.map((t) => t.amount));
          const at = whenParts(s.at);
          return (
            <li key={`${s.kind}:${s.tx}`} className="flex items-baseline justify-between gap-4 border-b border-line py-2">
              <span className="min-w-0 text-muted">
                {STEP_WORD[s.kind]}
                {at ? <span className="text-faint">, {at.day}</span> : null}
              </span>
              <Money a={out} tone={s.kind === "release" ? "accent" : "ink"} />
            </li>
          );
        })}
        <li className="flex items-baseline justify-between gap-4 pt-2">
          <span className="text-ink">{job.receipt?.addsUpToPrice ? "Total, the price" : "Total"}</span>
          <Money a={job.receipt?.paidOut} />
        </li>
      </ol>
    </div>
  );
}

function Rail({ job }: { job: JobDetail }) {
  const brief = job.documents?.brief;
  const released = job.negotiation?.released ?? job.advance.released;
  const early = released && released.wei !== "0" ? released : null;
  const asks = job.advance.asks;
  return (
    <div className="space-y-5">
      <Panel as="section" className="p-5 sm:p-6">
        <h2 className="t-micro text-faint">The brief</h2>
        {brief?.deliverable ? <p className="t-body mt-3 text-ink">{brief.deliverable}</p> : <p className="t-small mt-3 text-faint">The terms file is not published.</p>}
        {brief?.acceptanceCriteria.length ? (
          <>
            <p className="t-micro mt-5 text-faint">Done when</p>
            <ul className="mt-2 space-y-2">
              {brief.acceptanceCriteria.map((c, i) => (
                <li key={i} className="t-small flex gap-2 text-muted">
                  <Check aria-hidden className="mt-1 size-3.5 shrink-0 text-faint" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Panel>

      <Panel as="section" className="p-5 sm:p-6">
        <h2 className="t-micro text-faint">The money</h2>
        <Money a={job.price} size="md" className="mt-3 block" />
        <MoneyBar job={job} className="mt-4" />
        <dl className="t-small mt-5 space-y-2 border-t border-line pt-4">
          <div className="flex justify-between gap-4">
            <dt className="text-muted">Released early</dt>
            <dd>
              {early ? (
                <Money a={early} tone="accent" />
              ) : (
                <span className="text-faint">{asks ? `none, after ${asks} ${asks === 1 ? "ask" : "asks"}` : "none"}</span>
              )}
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-muted">Data bought</dt>
            <dd>
              <Money a={job.expensesRecorded} />
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-muted">Analyst&apos;s rate</dt>
            <dd className="text-ink">{job.creditChange ? `${pct(job.creditChange.beforeBps)} → ${pct(job.creditChange.afterBps)}` : <span className="text-faint">unchanged</span>}</dd>
          </div>
        </dl>
        <Steps job={job} />
        <Button href={`/job/?id=${job.jobId}`} variant="secondary" size="sm" arrow className="mt-5 w-full justify-center">
          {job.advance.asks ? "The job and its negotiation" : "The job and its timeline"}
        </Button>
      </Panel>

      <Panel as="section" className="p-5 sm:p-6">
        <h2 className="t-micro text-faint">The files</h2>
        <dl className="t-small mt-3 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted">Terms hash</dt>
            <dd>
              <Hash value={job.termsHash} label="terms hash" />
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted">Delivery hash</dt>
            <dd>
              <Hash value={job.deliveryHash} label="delivery hash" />
            </dd>
          </div>
        </dl>
        {job.documents?.delivery ? (
          <p className="t-small mt-4 text-faint">
            <a className="text-muted underline decoration-line-strong underline-offset-4 hover:text-ink" href={`${API_URL}${job.documents.delivery.url}`} target="_blank" rel="noopener noreferrer">
              The delivered file, byte for byte
            </a>
            . Hash it yourself: keccak256 must equal the delivery hash.
          </p>
        ) : null}
      </Panel>
    </div>
  );
}

function Body({ job }: { job: JobDetail }) {
  const doc = useDocument(job.deliveryHash);
  return (
    <>
      <HashCheck doc={doc} what="report" className="mb-8 rounded-ctl border border-line bg-surface px-4 py-3" />
      {doc && doc.state === "ok" && doc.matches ? <DocText text={doc.text} skipTitle className="max-w-[720px]" /> : null}
      {doc && doc.state === "ok" && !doc.matches ? <p className="t-body text-muted">The text is not shown because it does not match the hash on chain.</p> : null}
    </>
  );
}

export function ReportView() {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setId(readSubject("id", "job"));
    // the ID is only in the address bar: read after hydration, and again on back and forward
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  const valid = id !== null && isJobId(id);
  const got = useApi<JobDetail>(valid ? `/api/jobs/${id}` : null, 30000);

  if (id !== null && !valid) {
    return (
      <>
        <PageHeader back={BACK} title="Field report" />
        <Panel className="p-6 md:p-8">
          <p className="t-body text-muted">A report is opened by its job ID: /report/?id=0x followed by 64 hex characters.</p>
        </Panel>
      </>
    );
  }

  return (
    <Gate got={got} what={WHAT} rows={6} loading={<PageHeader back={BACK} title="Field report" />}>
      {(job) => (
        <>
          <PageHeader
            back={BACK}
            className="pb-6 md:pb-8"
            kicker={<span className="t-micro text-faint">Field report</span>}
            title={job.documents?.brief?.title || "Delivered work"}
          />
          <div className="t-body -mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-muted">
            <span className="inline-flex items-center gap-2">
              Asked by <Who p={job.customer} />
            </span>
            <span className="inline-flex items-center gap-2">
              Answered by <Who p={job.operator} />
            </span>
            {job.deliveredAt ? <span className="text-faint">Delivered {when(job.deliveredAt)}</span> : null}
            {job.status === "Accepted" ? <Chip tone="good">Settled</Chip> : <StatusChip status={job.status} disputed={job.disputed} />}
          </div>
          <div className="mt-10 grid gap-10 lg:grid-cols-12 lg:gap-12">
            <div className="min-w-0 lg:col-span-8">
              {job.deliveryHash ? <Body job={job} /> : <p className="t-body text-muted">Nothing has been delivered on this job yet.</p>}
            </div>
            <aside className="lg:col-span-4">
              <Rail job={job} />
            </aside>
          </div>
        </>
      )}
    </Gate>
  );
}
