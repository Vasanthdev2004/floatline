"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  ActionButton,
  Button,
  Chip,
  Count,
  Ext,
  Gate,
  Hash,
  JobsTable,
  Money,
  NetworkChip,
  Panel,
  Pct,
  delay,
  type StatusTone,
} from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import { amountFromWei, isAddress, pct, readSubject, share, short, sumAmounts, useApi, when, whenParts, type Amount, type Credit, type Job, type JobsList, type Pool } from "@/lib/api";
import { cn } from "@/lib/utils";

// /credit: the advance rate and limit of the Agent ID one 0x address holds, as FloatPool reports
// them. The page is a data screen: the rate and the limit in use first, the rate over its changes as
// a chart, then the jobs on both sides. The rule itself is three figure chips and one closed
// disclosure, not a paragraph.

type Step = NonNullable<Credit["rateHistory"]>[number] & { changePoints?: number };
type FloatPool = Pool["floatPool"];
type Rules = FloatPool["perId"];

const NOT_AN_ADDRESS = "That is not a 0x address. Paste 0x followed by 40 characters. Names are not looked up.";
const NO_ADDRESS = "Paste a 0x address: 0x followed by 40 characters.";
const NO_AGENT_ID = "This address holds no Agent ID, so it cannot create jobs or borrow.";

const wei = (a: Amount | null | undefined): bigint => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};
const isCredit = (s: Step) => !!s.at && /credited/i.test(s.reason);
const isWriteOff = (s: Step) => !!s.at && /write-off/i.test(s.reason);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const linkClass = "text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:decoration-ink";
const dayShort = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const timeShort = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

/**
 * The limit after each step of the rate history, worked out from what the API gives: the starting
 * limit (FloatPool settings), the current limit and the number of credited repayments. Only returned
 * when it reconciles exactly with the current limit; otherwise the history shows rates alone.
 */
function limitTrail(history: Step[], c: Credit, rules: Rules | null): Amount[] | null {
  if (!rules || !c.limit) return null;
  const starter = wei(rules.starterLimit);
  const max = wei(rules.maxLimit);
  const now = wei(c.limit);
  const credited = c.creditedRepayments ?? 0;
  if (history.filter(isCredit).length !== credited) return null;
  if (credited === 0) return now === starter ? history.map(() => amountFromWei(starter)) : null;
  if (now >= max || now <= starter) return null;
  const diff = now - starter;
  if (diff % BigInt(credited) !== 0n) return null;
  const step = diff / BigInt(credited);
  let k = 0n;
  return history.map((s) => {
    if (isCredit(s)) k += 1n;
    return amountFromWei(starter + step * k);
  });
}

/** The exact rule, kept behind a closed disclosure: the chips beside the heading carry the short form. */
function rulesText(r: Rules): string {
  return (
    `The rate starts at ${pct(r.startingRateBps)} and stays between ${pct(r.floorBps)} and ${pct(r.capBps)}. ` +
    `The limit starts at ${r.starterLimit.usdt} USDT and grows by ${r.limitStep.usdt} per credited job, up to ${r.maxLimit.usdt} USDT. ` +
    `A repayment is credited only when the customer accepted the job, the advance was at least ${r.minCreditPrincipal.usdt} USDT ` +
    (r.pairCreditCap === 1
      ? `and that customer has not credited this operator before.`
      : `and that customer has credited this operator fewer than ${r.pairCreditCap} times.`)
  );
}

/** A quiet figure chip: one number of the rule, named. */
function Figure({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-3 text-[12px] whitespace-nowrap text-muted">{children}</span>;
}

/**
 * The advance rate over its changes, as a step chart: one step per change, each the same width, so a
 * busy day and a quiet week read equally well. The line and its soft fill are the page's one yellow
 * series. Every change has a dot (green for a credited job, red for a write-off), the floor and the
 * cap are ruled, and the rate now is called out where the line ends.
 */
function RateChart({ history, lo, hi }: { history: Step[]; lo: number; hi: number }) {
  if (hi <= lo || history.length < 1) return null;
  const tall = 232;
  const top = 12; // percent of the plot kept clear above the cap and below the floor
  const bottom = 10;
  const n = history.length;
  const y = (bps: number) => top + ((hi - Math.min(hi, Math.max(lo, bps))) / (hi - lo)) * (100 - top - bottom);
  const x = (i: number) => (i / n) * 100;
  let line = "";
  history.forEach((s, i) => {
    line += i === 0 ? `M0 ${y(s.rateBps)}` : `H${x(i)}V${y(s.rateBps)}`;
  });
  line += "H100";
  const area = `${line}V100H0Z`;
  const now = history[n - 1].rateBps;
  const apart = (a: number, b: number) => (Math.abs(y(a) - y(b)) / 100) * tall >= 18;
  const showNow = apart(now, hi) && apart(now, lo);
  // Date labels: every change while there is room, otherwise the first, the last and two between.
  const dated = history.map((s, i) => ({ s, i })).filter(({ s, i }) => i > 0 && s.at);
  const keep = new Set<number>();
  if (dated.length <= 4) dated.forEach(({ i }) => keep.add(i));
  else [0, Math.round((dated.length - 1) / 3), Math.round(((dated.length - 1) * 2) / 3), dated.length - 1].forEach((k) => keep.add(dated[k].i));
  const lastDated = dated.length ? dated[dated.length - 1].i : -1;
  const said = history.map((s) => pct(s.rateBps)).join(", then ");
  return (
    <div role="img" aria-label={`Advance rate, one step per change: ${said}. The floor is ${pct(lo)} and the cap ${pct(hi)}.`}>
      <div aria-hidden className="flex">
        {/* y axis: the cap, the rate now, the floor */}
        <div className="relative w-10 shrink-0" style={{ height: tall }}>
          <span className="t-mono absolute left-0 -translate-y-1/2 text-[11px] text-faint" style={{ top: `${y(hi)}%` }}>
            {pct(hi)}
          </span>
          {showNow ? (
            <span className="t-mono absolute left-0 -translate-y-1/2 text-[11px] text-ink" style={{ top: `${y(now)}%` }}>
              {pct(now)}
            </span>
          ) : null}
          <span className="t-mono absolute left-0 -translate-y-1/2 text-[11px] text-faint" style={{ top: `${y(lo)}%` }}>
            {pct(lo)}
          </span>
        </div>

        {/* the plot; the right gutter holds the callout */}
        <div className="relative mr-[60px] min-w-0 flex-1" style={{ height: tall }}>
          <span className="absolute inset-x-0 h-px bg-line-strong" style={{ top: `${y(hi)}%` }} />
          <span className="absolute right-0 -translate-y-full pb-1.5 text-[11px] leading-none text-faint" style={{ top: `${y(hi)}%` }}>
            cap
          </span>
          <span className="absolute inset-x-0 h-px bg-line-strong" style={{ top: `${y(lo)}%` }} />
          <span className="absolute right-0 pt-1.5 text-[11px] leading-none text-faint" style={{ top: `${y(lo)}%` }}>
            floor
          </span>
          {showNow ? <span className="absolute inset-x-0 border-t border-dashed border-line-strong" style={{ top: `${y(now)}%` }} /> : null}
          {/* a faint rule at every change, so each dot reads against its date */}
          {history.map((_, i) => (i > 0 ? <span key={i} className="absolute inset-y-0 w-px bg-line" style={{ left: `${x(i)}%` }} /> : null))}

          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
            <defs>
              <linearGradient id="rate-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="var(--color-accent)" stopOpacity="0.24" />
                <stop offset="1" stopColor="var(--color-accent)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={area} fill="url(#rate-fill)" />
            <path d={line} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>

          {history.map((s, i) => {
            const tone = isCredit(s) ? "bg-good" : isWriteOff(s) ? "bg-danger" : "bg-faint";
            const what = i === 0 ? "Starting rate" : isCredit(s) ? "Credited job" : isWriteOff(s) ? "Write-off" : "Change";
            return (
              <span
                key={i}
                title={`${what}: ${pct(s.rateBps)}${s.at ? `, ${when(s.at)}` : ""}`}
                className={cn("absolute size-[9px] -translate-x-1/2 -translate-y-1/2 rounded-full ring-[3px] ring-surface", tone)}
                style={{ left: `${x(i)}%`, top: `${y(s.rateBps)}%` }}
              />
            );
          })}

          {/* where the line ends: the rate now */}
          <span className="absolute left-full size-[11px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-[3px] ring-surface" style={{ top: `${y(now)}%` }} />
          <span
            className="tnum absolute left-full ml-3 -translate-y-1/2 rounded-tag bg-accent px-1.5 py-0.5 text-[12px] leading-4 font-medium text-accent-ink"
            style={{ top: `${y(now)}%` }}
          >
            {pct(now)}
          </span>
        </div>
      </div>

      {/* x axis: the date of each change */}
      <div aria-hidden className="mt-3 flex">
        <div className="w-10 shrink-0" />
        <div className="relative mr-[60px] h-9 min-w-0 flex-1 text-[11px] leading-4">
          <span className="absolute left-0 top-0 text-faint">Start</span>
          {dated.map(({ s, i }) =>
            keep.has(i) ? (
              <span
                key={i}
                className={cn("absolute top-0 flex -translate-x-1/2 flex-col items-center whitespace-nowrap", i !== lastDated && "max-sm:hidden")}
                style={{ left: `${x(i)}%` }}
              >
                <span className="text-muted">{dayShort(s.at as string)}</span>
                <span className="t-mono text-[11px] text-faint">{timeShort(s.at as string)}</span>
              </span>
            ) : null,
          )}
          <span className="absolute left-full top-0 ml-3 text-muted">Now</span>
        </div>
      </div>
    </div>
  );
}

/** A label and its value, one row of the summary rail. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-3.5 last:border-b-0">
      <dt className="text-[13px] leading-5 text-muted">{label}</dt>
      <dd className="t-body text-right text-ink">{children}</dd>
    </div>
  );
}

/** A 13px sentence-case label over a figure: the data card's own label style. */
function Label({ children }: { children: ReactNode }) {
  return <p className="text-[13px] leading-5 text-muted">{children}</p>;
}

function LegendDot({ className }: { className: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", className)} />;
}

/** One cell of the counts strip under the summary: a figure and what it counts. */
function Tally({ n, danger, children }: { n: number; danger?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col-reverse justify-end gap-1 px-6 py-4 md:px-8">
      <dt className="text-[13px] leading-5 text-muted">{children}</dt>
      <dd className="t-num-md">
        <Count n={n} tone={danger && n ? "danger" : "ink"} />
      </dd>
    </div>
  );
}

const Sep = () => (
  <span aria-hidden className="mx-2 text-faint">
    ·
  </span>
);

/** The status chip: facts about write-offs, never a judgement. */
function standing(c: Credit): [string, StatusTone] {
  const offs = c.writeOffs ?? 0;
  const offsCustomer = c.writeOffsAsCustomer ?? 0;
  if (offs > 0) return c.limit && wei(c.lostPrincipal) >= wei(c.limit) ? ["Written off", "danger"] : ["Limit reduced", "danger"];
  if (offsCustomer > 0) return [`${offsCustomer} ${plural(offsCustomer, "write-off", "write-offs")} as customer`, "ended"];
  return ["No write-offs", "good"];
}

function Report({ c, pool }: { c: Credit; pool: FloatPool | null }) {
  const rules = pool?.perId ?? null;
  const limit = c.limit;
  const out = c.outstanding;
  const lost = c.lostPrincipal;
  const head = c.headroom;
  const used = sumAmounts(out, lost);
  const wOut = share(out, limit);
  const wLost = Math.min(1 - wOut, share(lost, limit));
  const offs = c.writeOffs ?? 0;
  const offsCustomer = c.writeOffsAsCustomer ?? 0;
  const credited = c.creditedRepayments ?? 0;
  const repaid = c.repayments ?? 0;
  const hasOut = wei(out) > 0n;
  const hasLoss = wei(lost) > 0n;
  const noHead = !!head && wei(head) === 0n;
  const [word, tone] = standing(c);

  const history = (c.rateHistory || []) as Step[];
  const limits = limitTrail(history, c, rules);
  const lostOn = (jobId: string | null) => {
    const job = jobId ? c.jobsAsOperator?.find((j) => j.jobId === jobId) : null;
    return job && "principal" in job.advance ? job.advance.principal : null;
  };
  const steps = history.map((s, i) => ({ s, i, prev: i ? history[i - 1].rateBps : null })).reverse();
  const changes = Math.max(0, history.length - 1);

  // jobs: the side that has jobs first; an empty side becomes one line under the other
  const sides: { title: string; side: "operator" | "customer"; jobs: Job[] }[] = [
    { title: "As operator", side: "operator", jobs: c.jobsAsOperator || [] },
    { title: "As customer", side: "customer", jobs: c.jobsAsCustomer || [] },
  ];
  const withJobs = sides.filter((s) => s.jobs.length);
  const noJobs = sides.filter((s) => !s.jobs.length);
  const who = c.agentId || short(c.address);

  return (
    <>
      {/* Summary: the Agent ID, its rate and how much of its limit is in use (8), the figures (4). */}
      <div className="enter grid gap-6 lg:grid-cols-12">
        <Panel className="card-dither flex flex-col lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line px-6 py-5 md:px-8">
            <div className="flex min-w-0 items-center gap-3.5">
              <Identicon address={c.address} size={40} className="rounded-ctl" />
              <div className="min-w-0">
                <h2 className={cn("t-h3 truncate", c.agentId ? "text-ink" : "text-faint")}>{c.agentId || "No Agent ID name"}</h2>
                <Hash value={c.address} href={c.url} label="address" className="-ml-1 pl-1" />
              </div>
            </div>
            <Chip tone={tone}>{word}</Chip>
          </div>

          <div className="grid gap-8 p-6 md:grid-cols-12 md:gap-6 md:p-8">
            <div className="md:col-span-5">
              <Label>Advance rate</Label>
              <p className="mt-2">
                <Pct bps={c.rateBps} size="xl" />
              </p>
              {noHead ? (
                <p className="t-small mt-3 text-danger">No headroom left, so the pool advances nothing.</p>
              ) : (
                <p className="t-small mt-3 text-faint">Of a job&apos;s price, at most.</p>
              )}
            </div>

            <div className="md:col-span-7">
              <Label>Limit in use</Label>
              <p className="mt-2 flex items-baseline">
                <Money a={used} size="lg" unit={null} />
                <span className="sr-only"> of </span>
                <span aria-hidden className="mx-2 text-[20px] text-faint">
                  /
                </span>
                <Money a={limit} size="md" tone="muted" />
              </p>
              <div
                className="mt-5 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-raised-2"
                role="img"
                aria-label={`${out?.usdt ?? "0.00"} USDT advanced${hasLoss ? `, ${lost?.usdt} USDT lost to write-offs` : ""} and ${head?.usdt ?? "0.00"} USDT available, of a ${limit?.usdt ?? "0.00"} USDT limit.`}
              >
                {wOut > 0 ? <span className="h-full shrink-0 bg-accent" style={{ width: `${wOut * 100}%` }} /> : null}
                {wLost > 0 ? <span className="h-full shrink-0 bg-danger" style={{ width: `${wLost * 100}%` }} /> : null}
              </div>
              <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[13px] leading-5 text-muted">
                <li className="flex items-center gap-2">
                  <LegendDot className={hasOut ? "bg-accent" : "border border-line-strong"} />
                  <Money a={out} unit={null} /> advanced
                </li>
                {hasLoss ? (
                  <li className="flex items-center gap-2">
                    <LegendDot className="bg-danger" />
                    <Money a={lost} unit={null} /> lost for good
                  </li>
                ) : null}
                <li className="flex items-center gap-2">
                  <LegendDot className="bg-raised-2" />
                  <Money a={head} unit={null} /> available
                </li>
              </ul>
            </div>
          </div>

          <dl className="mt-auto grid grid-cols-2 divide-x divide-line border-t border-line sm:grid-cols-4 max-sm:[&>div:nth-child(n+3)]:border-t max-sm:[&>div:nth-child(n+3)]:border-line max-sm:[&>div:nth-child(3)]:border-l-0">
            <Tally n={credited}>Credited {plural(credited, "job", "jobs")}</Tally>
            <Tally n={repaid}>{plural(repaid, "Advance", "Advances")} repaid</Tally>
            <Tally n={offs} danger>
              {plural(offs, "Write-off", "Write-offs")} as operator
            </Tally>
            <Tally n={offsCustomer} danger>
              {plural(offsCustomer, "Write-off", "Write-offs")} as customer
            </Tally>
          </dl>
        </Panel>

        <Panel className="flex flex-col lg:col-span-4">
          <dl className="px-6 py-2 md:px-8">
            <Row label="Limit">
              <Money a={limit} />
            </Row>
            <Row label="Available now">
              <Money a={head} tone={noHead ? "danger" : "ink"} />
            </Row>
            <Row label="Out on advances">
              <Money a={out} />
            </Row>
            <Row label="Lost for good">
              <Money a={lost} tone={hasLoss ? "danger" : "ink"} />
            </Row>
            <Row label="Its customer jobs can draw advances">{c.advanceEligibleAsCustomer ? "Yes" : "No"}</Row>
          </dl>
          {pool ? (
            <p className="mx-6 border-t border-line py-3.5 text-[13px] leading-5 text-faint md:mx-8">
              The pool advances at most <Money a={pool.caps.maxAdvance} className="text-muted" /> at a time, for a <Pct bps={pool.perId.feeBps} className="text-muted" /> fee.
            </p>
          ) : null}
          <div className="mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line px-6 py-4 md:px-8">
            <span className="t-small text-faint">Read from FloatPool</span>
            <NetworkChip />
          </div>
        </Panel>
      </div>

      {/* Rate history: the chart, and every change beside it, newest first, linked to its job. */}
      <section aria-labelledby="history-h" className="enter mt-10 md:mt-12" style={delay(60)}>
        <Panel>
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line px-6 py-5 md:px-8">
            <div className="flex items-baseline gap-3">
              <h2 id="history-h" className="t-h3 text-ink">
                Rate history
              </h2>
              <span className="t-small text-faint">
                <span className="tnum">{changes}</span> {plural(changes, "change", "changes")}
              </span>
            </div>
            {rules ? (
              <div className="flex flex-wrap gap-2">
                <Figure>
                  Starts at <span className="tnum text-ink">{pct(rules.startingRateBps)}</span>
                </Figure>
                <Figure>
                  <span className="tnum text-good">+{rules.stepBps / 100}</span> per credited job
                </Figure>
                <Figure>
                  <span className="tnum text-danger">−{rules.penaltyBps / 100}</span> per write-off
                </Figure>
              </div>
            ) : null}
          </div>

          <div className="grid lg:grid-cols-12">
            {rules ? (
              <div className="min-w-0 p-6 md:p-8 lg:col-span-7">
                <RateChart history={history} lo={rules.floorBps} hi={rules.capBps} />
              </div>
            ) : null}

            <ol className={cn("border-line p-6 md:p-8", rules ? "border-t lg:col-span-5 lg:border-l lg:border-t-0" : "lg:col-span-12")}>
              {steps.map(({ s, i, prev }, n) => {
                const credit = isCredit(s);
                const off = isWriteOff(s);
                const nodeTone = credit ? "bg-good" : off ? "bg-danger" : "border border-faint bg-surface";
                const t = whenParts(s.at);
                const lostHere = off ? lostOn(s.jobId) : null;
                const limitNow = limits?.[i];
                const limitBefore = i && limits ? limits[i - 1] : null;
                const last = n === steps.length - 1;
                const points = prev !== null ? (s.rateBps - prev) / 100 : null;
                return (
                  <li key={`${s.tx ?? "start"}-${i}`} className={cn("relative flex gap-4", !last && "pb-6")}>
                    {!last ? <span aria-hidden className="absolute -bottom-1 left-[3.5px] top-5 w-px bg-line-strong" /> : null}
                    <span aria-hidden className={cn("mt-[7px] size-2 shrink-0 rounded-full", nodeTone)} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                        <p className="text-[14px] leading-5 text-ink">
                          {credit || off ? (
                            s.jobId ? (
                              <>
                                Job{" "}
                                <a href={`/job/?id=${s.jobId}`} className={cn("t-mono", linkClass)} aria-label={`Job ${short(s.jobId)}`}>
                                  {short(s.jobId)}
                                </a>{" "}
                                {credit ? "accepted" : "written off"}
                              </>
                            ) : credit ? (
                              "Credited repayment"
                            ) : (
                              "Write-off"
                            )
                          ) : (
                            "Starting rate"
                          )}
                        </p>
                        {points !== null && points !== 0 ? (
                          <span
                            className={cn(
                              "tnum inline-flex h-5 items-center rounded-tag px-1.5 text-[12px] font-medium whitespace-nowrap",
                              points > 0 ? "bg-good/12 text-good" : "bg-danger/12 text-danger",
                            )}
                          >
                            {points > 0 ? "+" : "−"}
                            {Math.abs(points)} <span className="sr-only">points</span>
                            <span aria-hidden className="ml-1 font-normal opacity-80">
                              pts
                            </span>
                          </span>
                        ) : n === 0 ? (
                          <span className="text-[12px] text-faint">Now</span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-[13px] leading-5 text-muted">
                        {prev !== null ? (
                          <>
                            <Pct bps={prev} /> → <Pct bps={s.rateBps} />
                          </>
                        ) : (
                          <Pct bps={s.rateBps} />
                        )}
                        {credit && limitBefore && limitNow ? (
                          <>
                            <Sep />
                            limit <Money a={limitBefore} unit={null} /> → <Money a={limitNow} />
                          </>
                        ) : null}
                        {!credit && !off && limitNow ? (
                          <>
                            <Sep />
                            limit <Money a={limitNow} />
                          </>
                        ) : null}
                        {lostHere ? (
                          <>
                            <Sep />
                            <Money a={lostHere} tone="danger" /> lost
                          </>
                        ) : null}
                      </p>
                      {t ? (
                        <div className="-ml-1 mt-0.5 flex items-center gap-1">
                          <span className="t-mono pl-1 text-[12px] text-faint" title={when(s.at)}>
                            {t.day} · {t.time}
                          </span>
                          <Ext href={s.txUrl} label="Open the transaction on BscScan" />
                        </div>
                      ) : (
                        <p className="mt-0.5 text-[12px] leading-5 text-faint">The same for every new Agent ID</p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>

          {rules ? (
            <details className="group border-t border-line px-6 md:px-8">
              <summary className="flex h-12 cursor-pointer list-none items-center gap-2 text-[13px] text-muted transition-colors duration-150 hover:text-ink [&::-webkit-details-marker]:hidden">
                <span aria-hidden className="inline-block text-faint transition-transform duration-150 group-open:rotate-90">
                  ›
                </span>
                How the rate is set
              </summary>
              <p className="t-small max-w-[720px] pb-5 text-muted">{rulesText(rules)}</p>
            </details>
          ) : null}
        </Panel>
      </section>

      {/* Jobs on each side, from the event index. */}
      <section aria-labelledby="jobs-h" className="enter mt-14 md:mt-16" style={delay(120)}>
        <h2 id="jobs-h" className="t-h3 text-ink">
          Jobs
        </h2>
        {withJobs.map(({ title, side, jobs }) => (
          <div key={side} className="mt-6">
            <h3 className="mb-3 flex items-baseline gap-2 text-[14px] leading-5 font-medium text-ink">
              {title}
              <span className="tnum font-normal text-faint">{jobs.length}</span>
            </h3>
            <JobsTable jobs={jobs} side={side} label={`Jobs where ${who} is the ${side}, newest first. Each row opens the job.`} />
          </div>
        ))}
        {withJobs.length ? (
          noJobs.map(({ side }) => (
            <p key={side} className="t-small mt-4 text-faint">
              No jobs as {side} in the index.
            </p>
          ))
        ) : (
          <p className="t-small mt-4 border-t border-line pt-4 text-faint">No jobs for this Agent ID in the index, as operator or as customer.</p>
        )}
      </section>
    </>
  );
}

function NoAgentId({ c }: { c: Credit }) {
  return (
    <div className="enter grid gap-6 lg:grid-cols-12">
      <Panel className="p-6 md:p-8 lg:col-span-8">
        <div className="flex items-center gap-3.5">
          <Identicon address={c.address} size={40} className="rounded-ctl" />
          <div className="min-w-0">
            <h2 className="t-h3 text-ink">No Agent ID</h2>
            <Hash value={c.address} href={c.url} label="address" className="-ml-1 pl-1" />
          </div>
        </div>
        <p className="t-body mt-5 max-w-[560px] text-muted">{NO_AGENT_ID}</p>
        <Button variant="link" href="/join/" className="mt-5">
          How an agent gets set up
        </Button>
      </Panel>
    </div>
  );
}

function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading from the Floatline API">
      <div className="grid gap-6 lg:grid-cols-12">
        <div className="skel h-[340px] rounded-card lg:col-span-8" />
        <div className="skel h-[340px] rounded-card lg:col-span-4" style={{ animationDelay: "120ms" }} />
      </div>
      <div className="skel mt-10 h-[360px] rounded-card md:mt-12" style={{ animationDelay: "240ms" }} />
    </div>
  );
}

/**
 * Before any lookup: the parties of the newest jobs, each a link to its credit. They are addresses
 * that are already on chain in Floatline; choosing one is the same lookup by address as the form.
 */
function Recent({ onPick }: { onPick: (address: string) => void }) {
  const got = useApi<JobsList>("/api/jobs?limit=30");
  if (!got || got.state !== "ok") return null;
  const seen = new Set<string>();
  const picks: { address: string; name: string | null; role: string }[] = [];
  for (const role of ["operator", "customer"] as const) {
    for (const j of got.data.jobs) {
      const p = j[role];
      if (!p || seen.has(p.address.toLowerCase())) continue;
      seen.add(p.address.toLowerCase());
      picks.push({ address: p.address, name: p.agentId, role: role === "operator" ? "Operator" : "Customer" });
    }
  }
  if (!picks.length) return null;
  return (
    <section aria-labelledby="recent-h" className="enter mt-10">
      <h2 id="recent-h" className="text-[14px] leading-5 font-medium text-ink">
        From the newest jobs
      </h2>
      <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {picks.slice(0, 8).map((p) => (
          <li key={p.address}>
            <a
              href={`/credit/?address=${p.address}`}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                onPick(p.address);
              }}
              className="flex items-center gap-3 card rounded-card border border-line bg-surface card-link p-4"
            >
              <Identicon address={p.address} size={36} className="rounded-ctl" />
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate text-[14px] leading-5", p.name ? "text-ink" : "text-faint")}>{p.name || "No Agent ID name"}</span>
                <span className="t-mono block text-[12px] leading-5 text-faint">{short(p.address)}</span>
              </span>
              <span className="text-[12px] text-faint">{p.role}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CreditView() {
  const [address, setAddress] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const a = readSubject("address", "credit");
    /* eslint-disable react-hooks/set-state-in-effect -- the address is only in the address bar, read after hydration */
    setAddress(a);
    setTyped(a);
    if (a && !isAddress(a)) setError(NOT_AN_ADDRESS);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  const valid = !!address && isAddress(address);
  const got = useApi<Credit>(valid ? `/api/credit/${address}` : null);
  // the floor, the cap, the steps and the starting limit are FloatPool settings. The report waits
  // for them so nothing pops in afterwards; if they fail, the parts that need them are left out.
  const poolGot = useApi<Pool>(valid ? "/api/pool" : null);
  const poolPending = !poolGot || poolGot.state === "loading";
  const pool = poolGot && poolGot.state === "ok" ? poolGot.data.floatPool : null;

  const look = (v: string) => {
    setError("");
    setTyped(v);
    setAddress(v);
    window.history.replaceState(null, "", `/credit/?address=${v}`);
  };

  return (
    <>
      {/* A compact head: the title and one line on the left, the lookup on the right, on one row. */}
      <header className="grid gap-x-6 gap-y-6 pb-8 pt-[108px] md:pb-10 md:pt-[124px] lg:grid-cols-12 lg:items-end">
        <div className="lg:col-span-5">
          <h1 className="t-h2 text-ink">Credit</h1>
          <p className="t-body mt-2 text-muted">The advance rate and limit of one Agent ID, read from FloatPool.</p>
        </div>

        <form
          className="lg:col-span-7"
          role="search"
          aria-label="Look up the credit of an address"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const v = typed.trim();
            if (!isAddress(v)) {
              setError(v ? NOT_AN_ADDRESS : NO_ADDRESS);
              return;
            }
            look(v);
          }}
        >
          <label htmlFor="credit-address" className="text-[13px] leading-5 text-muted">
            0x address
          </label>
          <div className="mt-2 flex gap-2">
            <input
              id="credit-address"
              name="address"
              type="text"
              inputMode="text"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="0x…"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "credit-address-err" : undefined}
              className={cn(
                "t-mono h-11 min-w-0 flex-1 rounded-ctl border bg-surface px-3 text-ink transition-colors duration-150 placeholder:text-faint md:h-10",
                error ? "border-danger" : "border-line-strong",
              )}
            />
            <ActionButton type="submit" variant="secondary" className="h-11 md:h-10">
              Look up
            </ActionButton>
          </div>
          {error ? (
            <p id="credit-address-err" role="alert" className="t-small mt-2 text-danger">
              {error}
            </p>
          ) : null}
        </form>
      </header>

      {address === null ? null : !valid ? (
        <div className="border-t border-line pt-8">
          <p className="t-body max-w-[600px] text-muted">
            Paste the address of an operator or a customer, or open one from{" "}
            <a href="/jobs/" className={linkClass}>
              the jobs list
            </a>
            .
          </p>
          <Recent onPick={look} />
        </div>
      ) : (
        <Gate
          got={got}
          loading={<Loading />}
          what="the Agent ID's advance rate, limit, headroom, repayments, write-offs and rate history, each change linked to its transaction."
        >
          {(c) => (!c.hasAgentId ? <NoAgentId c={c} /> : poolPending ? <Loading /> : <Report c={c} pool={pool} />)}
        </Gate>
      )}
    </>
  );
}
