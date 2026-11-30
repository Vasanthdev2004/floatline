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
  Micro,
  Money,
  NetworkChip,
  Panel,
  Pct,
  StatusWord,
  delay,
  type StatusTone,
} from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import { amountFromWei, isAddress, pct, readSubject, share, short, sumAmounts, useApi, when, whenParts, type Amount, type Credit, type Job, type JobsList, type Pool, type Quote } from "@/lib/api";
import { cn } from "@/lib/utils";

// /credit: the advance rate and limit of the Agent ID one 0x address holds, as FloatPool reports
// them. The page is a data screen: the rate and the limit in use first, the rate over its changes as
// a chart, then the jobs on both sides. The rule itself is three figure chips and one closed
// disclosure, not a paragraph.

type Step = NonNullable<Credit["rateHistory"]>[number];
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
 * Replay FloatPool's limit rule against indexed repayments. Show historical limits only when
 * the replay matches both the on-chain repayment count and current limit.
 */
function limitTrail(history: Step[], c: Credit, rules: Rules | null): Amount[] | null {
  if (!rules || !c.limit) return null;
  const starter = wei(rules.starterLimit);
  const max = wei(rules.maxLimit);
  const step = wei(rules.limitStep);
  let limit = starter;
  let credited = 0;
  const trail = history.map((s) => {
    if (isCredit(s)) {
      credited += 1;
      limit = limit + step > max ? max : limit + step;
    }
    return amountFromWei(limit);
  });
  return credited === c.creditedRepayments && limit === wei(c.limit) ? trail : null;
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

/** Each indexed change gets equal width and a focusable target over its plateau. */
function RateChart({ history, limits, rules }: { history: Step[]; limits: Amount[] | null; rules: Rules | null }) {
  const [selected, setSelected] = useState<number | null>(null);
  const n = history.length;
  const rates = history.map((s) => s.rateBps);
  const lo = Math.min(rules?.floorBps ?? Infinity, ...rates);
  const hi = Math.max(rules?.capBps ?? -Infinity, ...rates);
  const y = (bps: number) => hi === lo ? 50 : 12 + ((hi - bps) / (hi - lo)) * 76;
  const x = (i: number) => (i / n) * 100;
  const line = rates.map((bps, i) => i === 0 ? `M0 ${y(bps)}` : `H${x(i)}V${y(bps)}`).join("") + "H100";
  const active = Math.min(selected ?? n - 1, n - 1);
  const step = history[active];
  const limit = limits?.[active];
  const stepName = (s: Step, i: number) => s.jobId ? `Job ${short(s.jobId)}` : i === 0 ? "Starting rate" : s.reason;
  // Date labels: every change while there is room, otherwise the first, the last and two between.
  const dated = history.flatMap((s, i) => i > 0 && s.at ? [{ at: s.at, i }] : []);
  const keep = new Set<number>();
  if (dated.length <= 4) dated.forEach(({ i }) => keep.add(i));
  else [0, Math.round((dated.length - 1) / 3), Math.round(((dated.length - 1) * 2) / 3), dated.length - 1].forEach((k) => keep.add(dated[k].i));
  const lastDated = dated.at(-1)?.i;
  return (
    <div role="group" aria-label="Advance rate by change">
      <div className="relative ml-10 mr-6 h-36 sm:h-44">
        {(hi === lo ? [hi] : [hi, lo]).map((bps) => (
          <div aria-hidden key={bps} className="absolute inset-x-0 border-t border-line-strong" style={{ top: `${y(bps)}%` }}>
            <span className="t-mono absolute right-full mr-2 -translate-y-1/2 text-[11px] text-faint">{pct(bps)}</span>
          </div>
        ))}
        {dated.map(({ i }) => <span aria-hidden key={i} className="absolute inset-y-0 w-px bg-line" style={{ left: `${x(i)}%` }} />)}
        <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible text-muted">
          <path d={line} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span aria-hidden className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-[1px] bg-ink ring-2 ring-surface" style={{ left: `${x(active)}%`, top: `${y(step.rateBps)}%` }} />

        {history.map((s, i) => (
          <button
            key={i}
            type="button"
            className="absolute inset-y-0 cursor-pointer focus-visible:z-10 focus-visible:-outline-offset-2 focus-visible:outline-ink"
            style={{ left: `${x(i)}%`, width: `${100 / n}%` }}
            aria-label={`${stepName(s, i)}, ${pct(s.rateBps)}${limits ? `, limit ${limits[i].usdt} USDT` : ""}`}
            aria-controls="rate-step-detail"
            onPointerEnter={() => setSelected(i)}
            onFocus={() => setSelected(i)}
            onClick={() => setSelected(i)}
          />
        ))}
      </div>

      <div aria-hidden className="relative mt-2 ml-10 mr-6 h-8 text-[11px] leading-4">
        <span className="absolute left-0 top-0 text-faint">Start</span>
        {dated.map(({ at, i }) =>
          keep.has(i) ? (
            <span
              key={i}
              className={cn("absolute top-0 flex -translate-x-1/2 flex-col items-center whitespace-nowrap", i !== lastDated && "max-sm:hidden")}
              style={{ left: `${x(i)}%` }}
            >
              <span className="text-muted">{dayShort(at)}</span>
              <span className="t-mono text-faint">{timeShort(at)}</span>
            </span>
          ) : null,
        )}
        <span className="absolute left-full top-0 ml-1 text-muted">Now</span>
      </div>

      <div id="rate-step-detail" className="mt-3 border-t border-line pt-3">
        <div key={active} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 motion-safe:transition-opacity motion-safe:duration-600 motion-safe:ease-out motion-safe:starting:opacity-50">
          <span className={cn("t-small min-w-0 text-muted", step.jobId && "t-mono")}>{stepName(step, active)}</span>
          <span className="t-small text-right text-muted">
            <Pct bps={step.rateBps} />
            {limit ? <><Sep /> limit <Money a={limit} /></> : null}
          </span>
        </div>
      </div>
    </div>
  );
}

/** A label and its value, one row of the summary rail. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-3 last:border-b-0">
      <dt className="text-[13px] leading-5 text-muted">{label}</dt>
      <dd className="t-body text-right text-ink">{children}</dd>
    </div>
  );
}

/** A 13px sentence-case label over a figure: the data card's own label style. */
function Label({ children }: { children: ReactNode }) {
  return <p className="text-[13px] leading-5 text-muted">{children}</p>;
}

function LegendKey({ className }: { className: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-[2px]", className)} />;
}

function OpenAdvances({ jobs }: { jobs: Job[] }) {
  const rows = jobs.flatMap((job) => {
    const { advance } = job;
    return advance.status === "Issued" && "principal" in advance ? [{ job, principal: advance.principal }] : [];
  });
  if (!rows.length) return null;

  const columns = "grid items-baseline gap-x-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)_5.5rem]";
  return (
    <section aria-labelledby="open-advances-h" className="border-t border-line px-6 pt-5 pb-4 md:px-8">
      <h3 id="open-advances-h" className="t-body font-medium text-ink">Open advances</h3>
      <div aria-hidden className={cn(columns, "mt-3 hidden pb-2 sm:grid")}>
        <Micro>Job</Micro>
        <Micro>Customer</Micro>
        <Micro>State</Micro>
        <Micro className="text-right">Principal</Micro>
      </div>
      <ul className="mt-2 divide-y divide-line border-y border-line sm:mt-0">
        {rows.map(({ job, principal }) => {
          const customer = job.customer;
          const name = customer?.agentId || (customer ? short(customer.address) : "Not given");
          return (
            <li key={job.jobId} className={cn(columns, "grid-cols-[minmax(0,1fr)_auto] gap-y-1 py-2.5")}>
              <a href={`/job/?id=${job.jobId}`} aria-label={`Job ${short(job.jobId)}`} className={cn("t-mono w-fit", linkClass)}>
                {short(job.jobId)}
              </a>
              <span className="t-small col-start-1 row-start-2 truncate text-muted sm:col-start-auto sm:row-start-auto" title={customer?.agentId || customer?.address}>
                <span className="sr-only">Customer </span>{name}
              </span>
              <StatusWord status={job.status} disputed={job.disputed} className="col-start-2 row-start-2 justify-self-end sm:col-start-auto sm:row-start-auto sm:justify-self-start" />
              <span className="t-small col-start-2 row-start-1 text-right sm:col-start-auto sm:row-start-auto">
                <span className="sr-only">Principal </span><Money a={principal} />
              </span>
            </li>
          );
        })}
      </ul>
      <p className="t-small mt-3 text-muted">Repayment at settlement frees that principal, while a write-off uses it up for good.</p>
    </section>
  );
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

const PRICE = /^\d{1,6}(\.\d{1,18})?$/;
// The rule that set the amount, as the end of "Set by …".
const SET_BY: Record<Quote["limitedBy"], string> = {
  rate: "the advance rate",
  headroom: "the headroom left on the limit",
  maxAdvance: "the pool's cap on one advance",
  budget: "the job's operating budget",
};

/**
 * What a new job at a given price would draw from the pool now, from GET /api/quote: the advance,
 * the rule that set it, and the price split into the advance, the fee and what the operator is paid
 * at settlement. When there would be no advance it says why, in the API's words. The last answer
 * stays on screen while the next one loads, so typing does not flash.
 */
function QuoteBox({ c, pool }: { c: Credit; pool: FloatPool | null }) {
  const [typed, setTyped] = useState("3.00");
  const [price, setPrice] = useState("3.00");
  useEffect(() => {
    const t = setTimeout(() => setPrice(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);
  const valid = PRICE.test(price);
  const got = useApi<Quote>(valid ? `/api/quote?operator=${c.address}&price=${price}` : null);
  const [held, setHeld] = useState<Quote | null>(null);
  if (got?.state === "ok" && got.data !== held) setHeld(got.data);
  const q = got?.state === "ok" ? got.data : held;
  const failed = got?.state === "problem" ? got.message : null;

  const of = (a: Amount) => (q ? share(a, q.price) * 100 : 0);
  return (
    <section aria-labelledby="quote-h" className="mx-6 border-t border-line pt-5 pb-4 md:mx-8">
      <h3 id="quote-h" className="t-body font-medium text-ink">
        On a new job
      </h3>
      <p className="mt-0.5 text-[13px] leading-5 text-muted">What the pool would advance right now.</p>

      <label className="mt-4 flex h-11 items-center gap-2 rounded-ctl border border-line-strong bg-surface px-3 transition-colors duration-150 focus-within:border-ink/40 md:h-10">
        <span className="text-[13px] text-muted">Job price</span>
        <input
          inputMode="decimal"
          autoComplete="off"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => setPrice(typed.trim())}
          aria-invalid={!PRICE.test(typed.trim()) || undefined}
          className="t-body tnum ml-auto w-24 min-w-0 bg-transparent text-right text-ink outline-none"
        />
        <span className="text-[12px] text-faint">USDT</span>
      </label>

      <div aria-live="polite" className="mt-4 min-h-[124px]">
        {!PRICE.test(typed.trim()) ? (
          <p className="t-small text-muted">Give the price in USDT, like 3 or 3.50.</p>
        ) : failed && !q ? (
          <p className="t-small text-muted">{failed}</p>
        ) : !q ? (
          <div aria-hidden className="space-y-3">
            <span className="skel block h-6 w-32 rounded-tag" />
            <span className="skel block h-2 w-full rounded-full" />
            <span className="skel block h-3 w-48 rounded-tag" />
          </div>
        ) : q.blocked ? (
          <>
            <p className="flex items-baseline justify-between gap-3">
              <span className="text-[13px] text-muted">Advance</span>
              <Money a={q.principal} size="md" tone="muted" />
            </p>
            <p className="t-small mt-2 text-muted">{q.blocked.message}</p>
          </>
        ) : (
          <>
            <p className="flex items-baseline justify-between gap-3">
              <span className="text-[13px] text-muted">Advance</span>
              <Money a={q.principal} size="md" tone="accent" />
            </p>
            <p className="mt-1 text-[12px] leading-4 text-faint">
              Set by {SET_BY[q.limitedBy]}
              {q.limitedBy === "rate" ? `, ${pct(q.rateBps)} of the price` : ""}.
            </p>
            <div
              role="img"
              aria-label={`Of ${q.price.usdt} USDT: ${q.principal.usdt} advanced now, a ${q.fee.usdt} fee, and ${q.atSettlement.operatorNet.usdt} paid to the operator at settlement.`}
              className="mt-3 flex h-2 gap-0.5 overflow-hidden rounded-full"
            >
              <span className="h-full shrink-0 bg-accent transition-[width] duration-300" style={{ width: `${of(q.principal)}%` }} />
              <span className="h-full shrink-0 bg-accent/45 transition-[width] duration-300" style={{ width: `${Math.max(of(q.fee), 0.8)}%` }} />
              <span className="h-full flex-1 bg-raised-2" />
            </div>
            <ul className="mt-2.5 space-y-1 text-[13px] leading-5 text-muted">
              <li className="flex items-center gap-2">
                <LegendKey className="bg-accent/45" />
                Pool fee, at settlement
                <Money a={q.fee} className="ml-auto text-ink" />
              </li>
              <li className="flex items-center gap-2">
                <LegendKey className="bg-raised-2" />
                Operator at settlement
                <Money a={q.atSettlement.operatorNet} className="ml-auto text-ink" />
              </li>
            </ul>
          </>
        )}
      </div>

      <p className="mt-3 text-[12px] leading-4 text-faint">
        Only jobs from an advance-eligible customer draw one.
        {pool ? (
          <>
            {" "}
            At most <Money a={pool.caps.maxAdvance} className="text-muted" /> per advance, for a <Pct bps={pool.perId.feeBps} className="text-muted" /> fee.
          </>
        ) : null}
      </p>
    </section>
  );
}

// The same job at every stage, so the stages compare: 3 USDT, the quote box's default.
const SAME_PRICE = 3n * 10n ** 18n;

/**
 * What the same job would draw at three points: the terms a new Agent ID starts on, this ID's
 * terms now, and its terms after one more credited job. Worked out from FloatPool's rule (rate ×
 * price, capped by the limit left after lifetime losses and by the pool's cap on one advance),
 * assuming nothing else is out on advance and a budget equal to the price. The jobs that moved the
 * terms are linked, so each change can be traced to the job behind it. Titled "Terms now", not
 * "earned": the panel shows credit terms, and nothing here is income.
 */
function TermsNow({ c, pool, who }: { c: Credit; pool: FloatPool | null; who: string }) {
  if (!pool || typeof c.rateBps !== "number" || !c.limit) return null;
  const r = pool.perId;
  const credited = c.creditedRepayments ?? 0;
  const offs = c.writeOffs ?? 0;
  const lost = wei(c.lostPrincipal);
  const maxAdvance = wei(pool.caps.maxAdvance);
  const maxLimit = wei(r.maxLimit);
  const rateAfter = (n: number) => {
    const base = r.startingRateBps + r.stepBps * n;
    const penalty = r.penaltyBps * offs;
    return Math.min(r.capBps, Math.max(r.floorBps, penalty >= base ? 0 : base - penalty));
  };
  const limitAfter = (n: number) => {
    const l = wei(r.starterLimit) + wei(r.limitStep) * BigInt(n);
    return l > maxLimit ? maxLimit : l;
  };
  const draw = (rateBps: number, limit: bigint, losses: bigint) => {
    const room = limit > losses ? limit - losses : 0n;
    let p = (SAME_PRICE * BigInt(rateBps)) / 10_000n;
    if (p > room) p = room;
    if (p > maxAdvance) p = maxAdvance;
    return p < wei(r.minAdvance) ? 0n : p;
  };
  const stages = [
    { key: "start", label: "A new Agent ID", rateBps: r.startingRateBps, limit: wei(r.starterLimit), p: draw(r.startingRateBps, wei(r.starterLimit), 0n) },
    { key: "now", label: `${who} now`, rateBps: c.rateBps, limit: wei(c.limit), p: draw(c.rateBps, wei(c.limit), lost) },
    { key: "next", label: "One more credit", rateBps: rateAfter(credited + 1), limit: limitAfter(credited + 1), p: draw(rateAfter(credited + 1), limitAfter(credited + 1), lost) },
  ];
  const [start, now, next] = stages;
  const top = stages.reduce((m, s) => (s.p > m ? s.p : m), 1n);
  const diff = now.p - start.p;
  const atTop = next.p === now.p && next.rateBps === now.rateBps && next.limit === now.limit;
  const moves = (c.rateHistory ?? []).filter((s) => s.jobId && (isCredit(s) || isWriteOff(s)));

  return (
    <section aria-labelledby="terms-now-h" className="enter mt-10 md:mt-12" style={delay(30)}>
      <Panel>
        <div className="border-b border-line px-6 py-5 md:px-8">
          <h2 id="terms-now-h" className="t-h3 text-ink">
            Terms now
          </h2>
          <p className="t-small mt-1 text-muted">
            What the same {amountFromWei(SAME_PRICE).usdt} USDT job would draw, worked out from FloatPool&apos;s rule with nothing else out on advance.
          </p>
        </div>
        <div className="grid gap-8 p-6 md:grid-cols-12 md:p-8">
          <div className="grid grid-cols-3 items-end gap-3 sm:gap-6 md:col-span-7">
            {stages.map((s) => (
              <figure key={s.key} className="min-w-0">
                <div className="flex h-[132px] items-end" aria-hidden>
                  <div
                    className={cn(
                      "w-full rounded-t-[6px] transition-[height] duration-500",
                      s.key === "now" ? "bg-accent" : s.key === "start" ? "bg-raised-2" : "border border-dashed border-line-strong bg-transparent",
                    )}
                    style={{ height: `${Math.max(4, Number((s.p * 1000n) / top) / 10)}%` }}
                  />
                </div>
                <figcaption className="mt-3 border-t border-line pt-3">
                  <span className="t-micro block truncate text-faint" title={s.label}>
                    {s.label}
                  </span>
                  <Money a={amountFromWei(s.p)} size="md" tone={s.key === "now" ? "accent" : s.key === "start" ? "muted" : "ink"} className="mt-1.5 block" />
                  <span className="mt-1 block text-[12px] leading-4 text-faint">
                    {pct(s.rateBps)} rate · {amountFromWei(s.limit).usdt} limit
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>
          <div className="t-small space-y-3 text-muted md:col-span-5">
            <p className="text-ink">
              {diff > 0n ? (
                <>
                  {who} draws {amountFromWei(diff).usdt} USDT more on this job than a new Agent ID would, after {credited} credited{" "}
                  {plural(credited, "job", "jobs")}.
                </>
              ) : diff < 0n ? (
                <>
                  {who} draws {amountFromWei(-diff).usdt} USDT less on this job than a new Agent ID would, after {offs} {plural(offs, "write-off", "write-offs")}.
                </>
              ) : credited > 0 ? (
                <>The rate has risen, but on a job this size the pool&apos;s cap on one advance still sets the amount.</>
              ) : (
                <>No credited jobs yet: these are the starting terms.</>
              )}
            </p>
            <p>
              {atTop
                ? "One more credited job would not change it: the rule's top rate, top limit or the pool's cap already applies."
                : `One more credited job${r.pairCreditCap === 1 ? ", for a customer it has not been credited with yet," : ""} would take it to ${amountFromWei(next.p).usdt} USDT.`}{" "}
              A job is credited when its customer accepts it and the advance was at least {r.minCreditPrincipal.usdt} USDT.
            </p>
            {moves.length ? (
              <ul className="space-y-1.5 border-t border-line pt-3">
                {moves.slice(-4).reverse().map((s, i) => (
                  <li key={`${s.jobId}-${i}`} className="flex items-baseline justify-between gap-3">
                    <a className={linkClass} href={`/job/?id=${s.jobId}`}>
                      {isCredit(s) ? "Credited" : "Written off"} on job {short(s.jobId!)}
                    </a>
                    <span className="tnum shrink-0 text-faint">{pct(s.rateBps)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      </Panel>
    </section>
  );
}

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

  const history = c.rateHistory ?? [];
  const showChart = history.length >= 2;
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
                <p className="t-small mt-3 text-muted">The limit is in use, so a new job draws no advance until one is repaid.</p>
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
                  <LegendKey className={hasOut ? "bg-accent" : "border border-line-strong"} />
                  <Money a={out} unit={null} /> advanced
                </li>
                {hasLoss ? (
                  <li className="flex items-center gap-2">
                    <LegendKey className="bg-danger" />
                    <Money a={lost} unit={null} /> lost for good
                  </li>
                ) : null}
                <li className="flex items-center gap-2">
                  <LegendKey className="bg-raised-2" />
                  <Money a={head} unit={null} /> available
                </li>
              </ul>
            </div>
          </div>

          <OpenAdvances jobs={c.jobsAsOperator ?? []} />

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
              <Money a={head} />
            </Row>
            <Row label="Out on advances">
              <Money a={out} />
            </Row>
            <Row label="Lost for good">
              <Money a={lost} tone={hasLoss ? "danger" : "ink"} />
            </Row>
            <Row label="Its customer jobs can draw advances">{c.advanceEligibleAsCustomer ? "Yes" : "No"}</Row>
          </dl>
          <QuoteBox c={c} pool={pool} />
          <div className="mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line px-6 py-4 md:px-8">
            <span className="t-small text-faint">Read from FloatPool</span>
            <NetworkChip />
          </div>
        </Panel>
      </div>

      <TermsNow c={c} pool={pool} who={who} />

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
            {showChart ? (
              <div className="min-w-0 p-6 md:p-8 lg:col-span-7">
                <RateChart key={c.address} history={history} limits={limits} rules={rules} />
              </div>
            ) : null}

            <ol className={cn("border-line p-6 md:p-8", showChart ? "border-t lg:col-span-5 lg:border-l lg:border-t-0" : "lg:col-span-12")}>
              {steps.map(({ s, i, prev }, n) => {
                const credit = isCredit(s);
                const off = isWriteOff(s);
                const nodeTone = credit || off ? "bg-faint" : "border border-faint bg-surface";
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
