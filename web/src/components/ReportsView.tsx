"use client";

import { ArrowRight } from "lucide-react";
import { Gate, Money, PageHeader, Panel, StatusWord } from "@/components/ds";
import { ago, pct, share, sumAmounts, useApi, useNow, type ReportRow, type Reports } from "@/lib/api";
import { MoneyBar, Who } from "./ReportParts";

// /reports: Field Reports. Questions a customer paid an Agent ID holder to answer, newest first.
// Each row says what was asked, the start of the answer, who asked and who answered, where the price
// went (anything released early, then the settlement or refund) and whether the analyst's credit
// moved. Every figure is the chain's; the text is the delivered file, whose hash the job carries.

const WHAT = "Delivered reports with their questions, the start of each answer, both parties, where the price went and how the analyst's credit moved.";

function Row({ r, now }: { r: ReportRow; now: number }) {
  const href = `/report/?id=${r.jobId}`;
  const state = r.status === "Accepted" ? "Settled" : r.disputed ? "Disputed" : r.status === "Refunded" ? "Refunded" : "In review";
  return (
    <Panel as="article" className="card-link relative grid gap-6 p-5 sm:p-6 md:grid-cols-12 md:gap-8">
      <div className="md:col-span-8">
        <p className="t-small flex flex-wrap items-center gap-x-2 text-faint">
          {r.status === "Accepted" ? <span className="text-ink">Settled</span> : <StatusWord status={r.status} disputed={r.disputed} />}
          <span aria-hidden>·</span>
          <span>delivered {ago(r.deliveredAt, now) || ""}</span>
        </p>
        <h2 className="mt-3 font-display text-[24px] leading-[1.2] tracking-[-0.012em] text-ink md:text-[28px]">
          <a href={href} className="after:absolute after:inset-0 after:content-['']" aria-label={`${r.brief?.title || "Report"}: ${state}`}>
            {r.brief?.title || "Delivered work"}
          </a>
        </h2>
        {r.excerpt ? <p className="t-body mt-3 line-clamp-3 max-w-[640px] text-muted">{r.excerpt}</p> : null}
        <p className="t-small mt-5 flex flex-wrap items-center gap-x-3 gap-y-2 text-faint">
          <span className="inline-flex items-center gap-2">
            asked by <Who p={r.customer} size={18} />
          </span>
          <ArrowRight aria-hidden className="size-3.5" />
          <span className="inline-flex items-center gap-2">
            answered by <Who p={r.operator} size={18} />
          </span>
        </p>
      </div>
      <div className="flex flex-col justify-between gap-5 border-t border-line pt-5 md:col-span-4 md:border-l md:border-t-0 md:pl-8 md:pt-0">
        <div>
          <p className="t-micro text-faint">Price</p>
          <Money a={r.price} size="md" className="mt-1.5 block" />
          <MoneyBar job={r} className="mt-4" />
        </div>
        <p className="t-small text-muted">
          {r.creditChange ? (
            <>
              Analyst&apos;s rate <span className="text-ink">{pct(r.creditChange.beforeBps)}</span> → <span className="text-ink">{pct(r.creditChange.afterBps)}</span>
            </>
          ) : r.status === "Accepted" ? (
            "Settled with no change to the analyst's rate"
          ) : r.status === "Refunded" ? (
            r.refund && r.refund.writtenOff.wei !== "0" ? (
              <>
                Refunded: the <Money a={r.refund.writtenOff} /> released early is written off against the analyst&apos;s Agent ID
              </>
            ) : (
              "Refunded: the analyst was not paid"
            )
          ) : r.disputed ? (
            "Disputed: the customer can still accept, or the team's Safe rules"
          ) : (
            "Waiting for the customer to accept or dispute"
          )}
        </p>
      </div>
    </Panel>
  );
}

function Totals({ rows }: { rows: ReportRow[] }) {
  const settled = rows.filter((r) => r.status === "Accepted" && r.settlement);
  // What settled reports paid their analysts in all: the early release plus the settlement, per job.
  const toAnalysts = sumAmounts(...settled.flatMap((r) => [r.settlement!.releasedEarly, r.settlement!.operatorNet]));
  const early = sumAmounts(...settled.map((r) => r.settlement!.releasedEarly));
  const cells: [string, React.ReactNode][] = [
    ["Reports", <span key="n" className="t-num-md text-ink">{rows.length}</span>],
    ["Paid to analysts", <Money key="a" a={toAnalysts} size="md" />],
    ["Of it, released early", <Money key="p" a={early} size="md" tone="accent" />],
  ];
  const earlyShare = share(early, toAnalysts);
  return (
    <div className="border-y border-line py-5">
      <dl className="grid grid-cols-3 gap-4">
        {cells.map(([label, v], i) => (
          <div key={label} className={i > 0 ? "border-l border-line pl-4" : undefined}>
            <dt className="t-micro text-faint">{label}</dt>
            <dd className="mt-2">{v}</dd>
          </div>
        ))}
      </dl>
      {settled.length ? (
        <div className="mt-5">
          <div
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-raised"
            role="img"
            aria-label={`Of ${toAnalysts.usdt} USDT paid to analysts, ${early.usdt} USDT was released early and the rest paid at settlement`}
          >
            {earlyShare > 0 ? <span className="h-full bg-accent" style={{ width: `${(earlyShare * 100).toFixed(1)}%` }} /> : null}
            <span className={earlyShare > 0 ? "ml-0.5 h-full flex-1 bg-ink/70" : "h-full flex-1 bg-ink/70"} />
          </div>
          <p className="t-small mt-2 text-faint">
            Across {settled.length} settled {settled.length === 1 ? "report" : "reports"}: released early by the customer, then paid at settlement.
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function ReportsView() {
  const got = useApi<Reports>("/api/reports?limit=100", 30000);
  const now = useNow(30000);
  return (
    <>
      <PageHeader
        title="Field reports"
        lead="Questions a customer paid an Agent ID holder to answer. Each report is the exact file the analyst delivered, checked against the hash on chain, next to where the money went and how the analyst's credit moved."
      />
      <Gate got={got} what={WHAT} rows={4}>
        {(data) =>
          data.reports.length ? (
            <>
              <Totals rows={data.reports} />
              <div className="mt-8 space-y-5">
                {data.reports.map((r) => (
                  <Row key={r.jobId} r={r} now={now} />
                ))}
              </div>
            </>
          ) : (
            <Panel className="p-6 md:p-8">
              <p className="t-h3 text-ink">No published reports yet.</p>
              <p className="t-body mt-2 max-w-[620px] text-muted">A report shows here once its analyst delivers it on chain and publishes the file.</p>
            </Panel>
          )
        }
      </Gate>
    </>
  );
}
