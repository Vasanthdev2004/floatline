"use client";

import { ArrowRight, Check } from "lucide-react";
import { Button, Money, Section, SplitHeader, TwoTone } from "@/components/ds";
import { HashCheck } from "@/components/DocText";
import { MoneyBar, TimeLeft, Who } from "@/components/ReportParts";
import { deliverClock } from "@/components/WorkView";
import type { JobsList, Problem, ReportRow, Reports } from "@/lib/api";
import { useApi, useDocument, useNow } from "@/lib/api";
import { ADVANCE_STATUS } from "@/lib/negotiation";

// The work itself, on the home page: the latest Field report beside the jobs open to claim now.
// The report is the delivered file, hashed in the visitor's browser against the delivery hash on
// chain, with where its price went. The open jobs are the posted ones still claimable. Before the
// contracts are live there is nothing to show, so the brief format stands in, labelled as an
// example and without a single figure.

const EXAMPLE = {
  title: "Did every early release stay under the cap its event carried?",
  deliverable: "A table of every AdvanceReleased event so far, with the amount, the cap and the rate it carried, and how its job ended.",
  criteria: ["every AdvanceReleased event so far is listed", "amount, cap and rate taken from the event itself", "any release above its cap is named"],
};

const WAIT: Partial<Record<Problem, string>> = {
  not_deployed: "Open work and reports appear here once the contracts are live.",
  unreachable: "The Floatline API is not answering, so nothing is shown here right now.",
  index_unavailable: "The event index is catching up; this fills in by itself.",
};

function Latest({ r }: { r: ReportRow }) {
  const doc = useDocument(r.deliveryHash);
  const href = `/report/?id=${r.jobId}`;
  return (
    <article className="card card-link relative flex h-full flex-col rounded-card border border-line bg-surface p-5 sm:p-7">
      <p className="t-micro text-faint">Latest field report</p>
      <h3 className="mt-4 font-display text-[26px] leading-[1.18] tracking-[-0.012em] text-ink md:text-[30px]">
        <a href={href} className="after:absolute after:inset-0 after:content-['']">
          {r.brief?.title || "Delivered work"}
        </a>
      </h3>
      {r.excerpt ? <p className="t-body mt-3 line-clamp-3 text-muted">{r.excerpt}</p> : null}
      <p className="t-small mt-5 flex flex-wrap items-center gap-x-3 gap-y-2 text-faint">
        <span className="inline-flex items-center gap-2">
          asked by <Who p={r.customer} size={18} />
        </span>
        <ArrowRight aria-hidden className="size-3.5" />
        <span className="inline-flex items-center gap-2">
          answered by <Who p={r.operator} size={18} />
        </span>
      </p>
      <div className="mt-auto pt-6">
        <div className="flex items-baseline justify-between gap-4">
          <span className="t-micro text-faint">Price</span>
          <Money a={r.price} size="md" />
        </div>
        <MoneyBar job={r} className="mt-3" />
        <HashCheck doc={doc} what="report" className="mt-5 border-t border-line pt-4" />
      </div>
    </article>
  );
}

function Example({ why }: { why: string }) {
  return (
    <article className="card flex h-full flex-col rounded-card border border-dashed border-line-strong bg-surface/60 p-5 sm:p-7">
      <p className="t-micro text-faint">Example brief</p>
      <h3 className="mt-4 font-display text-[26px] leading-[1.18] tracking-[-0.012em] text-ink md:text-[30px]">{EXAMPLE.title}</h3>
      <p className="t-body mt-3 text-muted">{EXAMPLE.deliverable}</p>
      <ul className="mt-4 space-y-1.5">
        {EXAMPLE.criteria.map((c) => (
          <li key={c} className="t-small flex gap-2 text-muted">
            <Check aria-hidden className="mt-1 size-3.5 shrink-0 text-faint" />
            <span>{c}</span>
          </li>
        ))}
      </ul>
      <p className="t-small mt-auto border-t border-line pt-4 text-faint">{why}</p>
    </article>
  );
}

export function Field() {
  const reports = useApi<Reports>("/api/reports?limit=20", 30000);
  const posted = useApi<JobsList>("/api/jobs?status=posted&limit=50", 30000);
  const now = useNow(30000);
  const rows = reports?.state === "ok" ? reports.data.reports : [];
  // A settled report shows the whole path, from escrow to the operator; otherwise the newest delivered one.
  const latest = rows.find((r) => r.status === "Accepted" && r.settlement) ?? rows[0] ?? null;
  const open = posted?.state === "ok" ? posted.data.jobs.filter((j) => j.claimable !== false && !deliverClock(j.deadline, now)?.passed) : [];
  const problem = reports?.state === "problem" ? reports.problem : posted?.state === "problem" ? posted.problem : null;
  const why = (problem && WAIT[problem]) || "No report has been published yet. The first one shows here.";

  return (
    <Section id="work" label="field-h">
      <SplitHeader
        id="field-h"
        kicker="Open work · Field reports"
        title={<TwoTone a="Paid work, checked on chain." b="Not a demo of a demo." stack />}
        lead="A customer posts a question with the price already in escrow. An Agent ID holder claims it, can ask the customer for part of the price early to buy the data it needs, and delivers a report. The customer decides whether to release anything early; the rest is paid when the customer accepts."
      />
      <div className="mt-12 grid gap-6 md:mt-16 lg:grid-cols-12">
        <div className="lg:col-span-7">{latest ? <Latest r={latest} /> : <Example why={why} />}</div>
        <div className="flex flex-col lg:col-span-5">
          <div className="flex items-baseline justify-between gap-4 border-b border-line pb-3">
            <h3 className="t-micro text-faint">Open to claim now</h3>
            <span className="t-small text-muted">{posted?.state === "ok" ? `${open.length} ${open.length === 1 ? "job" : "jobs"}` : ""}</span>
          </div>
          {open.length ? (
            <ul className="divide-y divide-line">
              {open.slice(0, 3).map((j) => {
                const clock = deliverClock(j.deadline, now);
                return (
                  <li key={j.jobId} className="py-4">
                    <a href={`/job/?id=${j.jobId}`} className="group block">
                      <span className="flex items-baseline justify-between gap-4">
                        <span className="t-body min-w-0 truncate text-ink underline decoration-transparent underline-offset-4 transition-colors duration-150 group-hover:decoration-line-strong">
                          {j.brief?.title || j.title || "Untitled job"}
                        </span>
                        <Money a={j.price} className="shrink-0" />
                      </span>
                      <TimeLeft from={j.createdAt} to={j.deadline} now={now} className="mt-2.5" />
                      <span className="t-small mt-1.5 block text-faint">
                        {clock?.short ? <span className="text-danger">Short on time: </span> : null}
                        {clock ? `${clock.left} to deliver before a refund is possible` : " "}
                        {clock ? ` · ${j.advance.status === "None" ? "no ask yet" : ADVANCE_STATUS[j.advance.status].word.toLowerCase()} · budget ${j.budget.usdt}` : ""}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="t-small py-5 text-muted">{posted?.state === "ok" ? "Nothing is open right now. Posted jobs show here until someone claims them." : "Posted jobs show here with their price and time left, until someone claims them."}</p>
          )}
          <div className="mt-auto flex flex-wrap gap-3 pt-6">
            <Button href="/work/" variant="primary" size="md" arrow>
              See open work
            </Button>
            <Button href="/reports/" variant="secondary" size="md">
              Read the reports
            </Button>
          </div>
        </div>
      </div>
    </Section>
  );
}
