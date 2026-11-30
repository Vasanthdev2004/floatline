"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ActionButton, Button, Chip, Count, Ext, Gate, Hash, JobsTable, Money, NetworkChip, Panel, Pct, delay, type StatusTone } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import {
  amountFromWei,
  isAddress,
  pct,
  readSubject,
  share,
  short,
  sumAmounts,
  useApi,
  when,
  whenParts,
  type Amount,
  type Credit,
  type EarlyRelease,
  type Job,
  type JobsList,
  type Quote,
  type Rules,
} from "@/lib/api";
import { advanceStatusState, LIMITED_BY } from "@/lib/negotiation";
import { cn } from "@/lib/utils";

// /credit: the rate, limit and headroom of the Agent ID one 0x address holds, as JobVault reports
// them. Together with a job's budget they cap what a customer can release to that ID early:
// min(price × rate, headroom, budget). The page reads as a record: the rate and the limit in use
// first, with the cap on a new job beside them; then every early release made to the ID and what it
// did as a customer; then the cap on the same job at three points, the rate over its changes, and
// the jobs on both sides.

type Held = Extract<Credit, { hasAgentId: true }>;
type Step = Held["rateHistory"][number];
type PerId = Rules["perId"];

const NOT_AN_ADDRESS = "That is not a 0x address. Paste 0x followed by 40 characters. Names are not looked up.";
const NO_ADDRESS = "Paste a 0x address: 0x followed by 40 characters.";
const NO_AGENT_ID = "This address holds no Agent ID, so it cannot create, post, claim or fund jobs, ask for an early release or release one.";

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
 * The amount in cents, or exact when rounding to cents would hide which side of `line` it sits on
 * (spec 19, A10): 0.999 is never shown as 1.00 next to the 1 USDT credit and penalty line.
 */
function nearLine(a: Amount, line: Amount | null | undefined): string {
  return line && a.usdt === line.usdt && a.wei !== line.wei ? a.exact : a.usdt;
}

/**
 * Replay JobVault's limit rule against the indexed credits. Show historical limits only when the
 * replay matches both the on-chain credit count and the current limit.
 */
function limitTrail(history: Step[], c: Held, rules: PerId | null): Amount[] | null {
  if (!rules) return null;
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

/** The rate after `credited` credits and `penalties` penalties (spec 19, A4): growth stops at the top rate, then the penalties come off. */
function rateFor(r: PerId, credited: number, penalties: number): number {
  const grown = Math.min(r.capBps, r.startingRateBps + r.stepBps * credited);
  const cut = r.penaltyBps * penalties;
  return Math.max(r.floorBps, cut >= grown ? 0 : grown - cut);
}

function limitFor(r: PerId, credited: number): bigint {
  const l = wei(r.starterLimit) + wei(r.limitStep) * BigInt(credited);
  return l > wei(r.maxLimit) ? wei(r.maxLimit) : l;
}

/** The exact rule, kept behind a closed disclosure: the chips beside the heading carry the short form. */
function rulesText(r: PerId): string {
  return (
    `The rate starts at ${pct(r.startingRateBps)}. Each credited job adds ${r.stepBps / 100} points, up to ${pct(r.capBps)}. ` +
    `Then each write-off of ${r.minCreditPrincipal.usdt} USDT or more takes ${r.penaltyBps / 100} points off, never below ${pct(r.floorBps)}. ` +
    `Growth stops at the top before the penalties come off, so a penalty always lowers the rate. ` +
    `Every write-off, of any size, comes off the headroom for good. ` +
    `The limit starts at ${r.starterLimit.usdt} USDT and grows by ${r.limitStep.usdt} per credited job, up to ${r.maxLimit.usdt} USDT. It never falls. ` +
    `A job is credited only when its customer accepts the delivery itself, the early release was at least ${r.minCreditPrincipal.usdt} USDT, ` +
    (r.pairCreditCap === 1 ? "that customer has not credited this operator before, " : `that customer has credited this operator fewer than ${r.pairCreditCap} times, `) +
    `and the customer has granted fewer than ${r.maxCreditsGranted} credits.`
  );
}

/** A quiet figure chip: one number of the rule, named. */
function Figure({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-3 text-[12px] whitespace-nowrap text-muted">{children}</span>;
}

/** Each indexed change gets equal width and a focusable target over its plateau. */
function RateChart({ history, limits, rules }: { history: Step[]; limits: Amount[] | null; rules: PerId | null }) {
  const [selected, setSelected] = useState<number | null>(null);
  const n = history.length;
  const rates = history.map((s) => s.rateBps);
  const lo = Math.min(rules?.floorBps ?? Infinity, ...rates);
  const hi = Math.max(rules?.capBps ?? -Infinity, ...rates);
  const y = (bps: number) => (hi === lo ? 50 : 12 + ((hi - bps) / (hi - lo)) * 76);
  const x = (i: number) => (i / n) * 100;
  const line = rates.map((bps, i) => (i === 0 ? `M0 ${y(bps)}` : `H${x(i)}V${y(bps)}`)).join("") + "H100";
  const active = Math.min(selected ?? n - 1, n - 1);
  const step = history[active];
  const limit = limits?.[active];
  const stepName = (s: Step, i: number) => (s.jobId ? `Job ${short(s.jobId)}` : i === 0 ? "Starting rate" : s.reason);
  // Date labels: every change while there is room, otherwise the first, the last and two between.
  const dated = history.flatMap((s, i) => (i > 0 && s.at ? [{ at: s.at, i }] : []));
  const keep = new Set<number>();
  if (dated.length <= 4) dated.forEach(({ i }) => keep.add(i));
  else [0, Math.round((dated.length - 1) / 3), Math.round(((dated.length - 1) * 2) / 3), dated.length - 1].forEach((k) => keep.add(dated[k].i));
  const lastDated = dated.at(-1)?.i;
  return (
    <div role="group" aria-label="Rate by change">
      <div className="relative ml-10 mr-6 h-36 sm:h-44">
        {(hi === lo ? [hi] : [hi, lo]).map((bps) => (
          <div aria-hidden key={bps} className="absolute inset-x-0 border-t border-line-strong" style={{ top: `${y(bps)}%` }}>
            <span className="t-mono absolute right-full mr-2 -translate-y-1/2 text-[11px] text-faint">{pct(bps)}</span>
          </div>
        ))}
        {dated.map(({ i }) => (
          <span aria-hidden key={i} className="absolute inset-y-0 w-px bg-line" style={{ left: `${x(i)}%` }} />
        ))}
        <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible text-muted">
          <path d={line} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span
          aria-hidden
          className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-[1px] bg-ink ring-2 ring-surface"
          style={{ left: `${x(active)}%`, top: `${y(step.rateBps)}%` }}
        />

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
        <div
          key={active}
          className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 motion-safe:transition-opacity motion-safe:duration-600 motion-safe:ease-out motion-safe:starting:opacity-50"
        >
          <span className={cn("t-small min-w-0 text-muted", step.jobId && "t-mono")}>{stepName(step, active)}</span>
          <span className="t-small text-right text-muted">
            <Pct bps={step.rateBps} />
            {limit ? (
              <>
                <Sep /> limit <Money a={limit} />
              </>
            ) : null}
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

/** One cell of the counts strip under the summary: a figure, what it counts and one line of context. */
function Tally({ n, danger, sub, children }: { n: number; danger?: boolean; sub?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col-reverse justify-end gap-1 px-6 py-4 md:px-8">
      {sub ? <p className="text-[12px] leading-4 text-faint">{sub}</p> : null}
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

// ---------------------------------------------------------------- the cap on a new job

const PRICE = /^\d{1,6}(\.\d{1,18})?$/;
const TERMS: { key: keyof Quote["steps"]; label: (q: Quote) => string }[] = [
  { key: "rate", label: (q) => `${q.price.usdt} price × ${pct(q.rateBps)} rate` },
  { key: "headroom", label: () => "Headroom left on the limit" },
  { key: "budget", label: () => "Budget for this job" },
];

/**
 * The cap on a job this ID has not made yet, from GET /api/quote: min(price × rate, headroom,
 * budget), each term drawn as a bar against the price, the one that sets the cap in yellow. Below
 * it, the price split if the customer released the whole cap. When no ask would be possible it says
 * why, in the API's words. The last answer stays on screen while the next one loads, so typing does
 * not flash.
 */
function QuoteBox({ c }: { c: Held }) {
  const [typed, setTyped] = useState("3.00");
  const [typedBudget, setTypedBudget] = useState("");
  const [asked, setAsked] = useState({ price: "3.00", budget: "" });
  useEffect(() => {
    const t = setTimeout(() => setAsked({ price: typed.trim(), budget: typedBudget.trim() }), 300);
    return () => clearTimeout(t);
  }, [typed, typedBudget]);
  const priceOk = PRICE.test(asked.price);
  const budgetOk = !asked.budget || PRICE.test(asked.budget);
  const path = priceOk && budgetOk ? `/api/quote?operator=${c.address}&price=${asked.price}${asked.budget ? `&budget=${asked.budget}` : ""}` : null;
  const got = useApi<Quote>(path);
  const [held, setHeld] = useState<Quote | null>(null);
  if (got?.state === "ok" && got.data !== held) setHeld(got.data);
  const failed = got?.state === "problem" ? got.message || "The API could not work out the cap. Try again in a minute." : null;
  const q = got?.state === "ok" ? got.data : failed ? null : held;
  const typedPriceOk = PRICE.test(typed.trim());
  const typedBudgetOk = !typedBudget.trim() || PRICE.test(typedBudget.trim());
  const input = "t-body tnum ml-auto w-20 min-w-0 bg-transparent text-right text-ink outline-none placeholder:text-faint";
  const field = "flex h-11 min-w-0 items-center gap-2 rounded-ctl border border-line-strong bg-surface px-3 transition-colors duration-150 focus-within:border-ink/40 md:h-10";

  return (
    <section aria-labelledby="quote-h" className="grid gap-x-6 gap-y-5 border-t border-line p-6 md:grid-cols-12 md:p-8">
      <div className="flex flex-col md:col-span-5">
        <h3 id="quote-h" className="t-body font-medium text-ink">
          On a new job
        </h3>
        <p className="mt-0.5 text-[13px] leading-5 text-muted">The most a customer could release to it early, right now.</p>

        <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-1">
          <label className={field}>
            <span className="text-[13px] text-muted">Price</span>
            <input
              inputMode="decimal"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onBlur={() => setAsked({ price: typed.trim(), budget: typedBudget.trim() })}
              aria-invalid={!typedPriceOk || undefined}
              className={input}
            />
          </label>
          <label className={field}>
            <span className="text-[13px] text-muted">Budget</span>
            <input
              inputMode="decimal"
              autoComplete="off"
              placeholder="= price"
              value={typedBudget}
              onChange={(e) => setTypedBudget(e.target.value)}
              onBlur={() => setAsked({ price: typed.trim(), budget: typedBudget.trim() })}
              aria-invalid={!typedBudgetOk || undefined}
              className={input}
            />
          </label>
        </div>

        <p className="mt-4 text-[12px] leading-4 text-faint md:mt-auto md:pt-4">
          An estimate on live state. JobVault checks the cap again when the operator asks and when the customer releases, and the customer decides whether to release anything.
        </p>
      </div>

      <div aria-live="polite" className="min-h-[220px] md:col-span-7">
        {!typedPriceOk ? (
          <p className="t-small text-muted">Give the price in USDT, like 3 or 3.50.</p>
        ) : !typedBudgetOk ? (
          <p className="t-small text-muted">Give the budget in USDT, or leave it empty to use the price.</p>
        ) : failed ? (
          <p className="t-small text-muted">{failed}</p>
        ) : !q ? (
          <div aria-hidden className="space-y-3">
            <span className="skel block h-6 w-32 rounded-tag" />
            <span className="skel block h-2 w-full rounded-full" />
            <span className="skel block h-2 w-3/4 rounded-full" />
            <span className="skel block h-2 w-full rounded-full" />
          </div>
        ) : (
          <CapWorking q={q} />
        )}
      </div>
    </section>
  );
}

/** The cap worked out: the three terms as bars against the price, the smallest one marked. */
function CapWorking({ q }: { q: Quote }) {
  const blocked = !!q.blocked;
  const rest = amountFromWei(wei(q.price) > wei(q.cap) ? wei(q.price) - wei(q.cap) : 0n);
  return (
    <>
      <p className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] text-muted">Cap</span>
        <Money a={q.cap} size="md" tone={blocked ? "muted" : "accent"} />
      </p>
      <p className="mt-1 text-right text-[12px] leading-4 text-faint">the smallest of the three, {LIMITED_BY[q.limitedBy].tag}</p>

      <ul className="mt-3 space-y-2.5" aria-label="The three amounts the cap is the smallest of">
        {TERMS.map(({ key, label }) => {
          const a = q.steps[key];
          const binds = q.limitedBy === key;
          const over = wei(a) > wei(q.price);
          return (
            <li key={key}>
              <span className="flex items-baseline justify-between gap-3 text-[13px] leading-5">
                <span className={cn("min-w-0 truncate", binds ? "text-ink" : "text-muted")}>
                  {label(q)}
                  {binds ? <span className="ml-2 text-[11px] font-medium tracking-[0.04em] text-accent uppercase">binds</span> : null}
                </span>
                <Money a={a} unit={null} className={binds ? "text-ink" : "text-muted"} />
              </span>
              <span aria-hidden className="mt-1 flex h-1.5 items-center gap-1">
                <span className="relative block h-full flex-1 overflow-hidden rounded-full bg-raised-2">
                  <span
                    className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-300", binds ? "bg-accent" : "bg-faint/60")}
                    style={{ width: `${Math.max(1.5, share(a, q.price) * 100)}%` }}
                  />
                </span>
                {over ? <span className="text-[10px] leading-none text-faint">›</span> : null}
              </span>
            </li>
          );
        })}
      </ul>

      {blocked ? (
        <p className="t-small mt-3 text-muted">{q.blocked?.message}</p>
      ) : (
        <>
          <div
            role="img"
            aria-label={`If the customer released all of it: ${q.ifReleasedInFull.releasedEarly.usdt} USDT early and ${q.ifReleasedInFull.atSettlement.usdt} USDT at settlement, of ${q.price.usdt}.`}
            className="mt-4 flex h-2 gap-0.5 overflow-hidden rounded-full"
          >
            <span className="h-full shrink-0 bg-accent transition-[width] duration-300" style={{ width: `${share(q.cap, q.price) * 100}%` }} />
            <span className="h-full flex-1 bg-raised-2" />
          </div>
          <ul className="mt-2 space-y-1 text-[13px] leading-5 text-muted">
            <li className="flex items-center gap-2">
              <LegendKey className="bg-accent" />
              If all of it is released early
              <Money a={q.ifReleasedInFull.releasedEarly} className="ml-auto text-ink" />
            </li>
            <li className="flex items-center gap-2">
              <LegendKey className="bg-raised-2" />
              Then paid at settlement
              <Money a={rest} className="ml-auto text-ink" />
            </li>
          </ul>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- terms now

// The same job at every stage, so the stages compare: 3 USDT with a 3 USDT budget, the quote box's default.
const SAME_PRICE = 3n * 10n ** 18n;

/**
 * The cap the same job would allow at three points: the terms a new Agent ID starts on, this ID's
 * terms now, and its terms after one more credited job. Worked out from JobVault's formulas (spec
 * 19, A4: growth stops at the top rate, then the penalties come off), with the budget equal to the
 * price and nothing else released on open jobs. Each bar is price × rate; the part the headroom held
 * back is hatched. The jobs that moved the terms are linked, so each change can be traced. Titled
 * "Terms now": the panel shows credit terms only, never a return.
 */
function TermsNow({ c, rules, who }: { c: Held; rules: PerId | null; who: string }) {
  if (!rules) return null;
  const r = rules;
  const credited = c.creditedRepayments;
  const offs = c.writeOffs;
  const penalties = c.penalties;
  const lost = wei(c.lostPrincipal);
  const min = wei(r.minAdvance);
  const capOn = (rateBps: number, limit: bigint, losses: bigint) => {
    const byRate = (SAME_PRICE * BigInt(rateBps)) / 10_000n;
    const room = limit > losses ? limit - losses : 0n;
    let cap = byRate < room ? byRate : room;
    if (cap > SAME_PRICE) cap = SAME_PRICE;
    if (cap < min) cap = 0n;
    return { byRate, cap };
  };
  const stages = [
    { key: "start", label: "A new Agent ID", rateBps: r.startingRateBps, limit: wei(r.starterLimit), losses: 0n },
    { key: "now", label: `${who} now`, rateBps: c.rateBps, limit: wei(c.limit), losses: lost },
    { key: "next", label: "One more credit", rateBps: rateFor(r, credited + 1, penalties), limit: limitFor(r, credited + 1), losses: lost },
  ].map((s) => ({ ...s, ...capOn(s.rateBps, s.limit, s.losses) }));
  const [start, now, next] = stages;
  const top = stages.reduce((m, s) => (s.byRate > m ? s.byRate : m), 1n);
  const anyHeld = stages.some((s) => s.byRate > s.cap);
  const diff = now.cap - start.cap;
  const flat = next.cap === now.cap;
  const rateTop = rateFor(r, credited + 1, penalties) === c.rateBps;
  const ceiling = rateFor(r, 1_000, penalties);
  const moves = c.rateHistory.filter((s) => s.jobId && (isCredit(s) || isWriteOff(s)));
  const usd = (w: bigint) => amountFromWei(w).usdt;
  // "1 write-off of 1.00 USDT or more", "2 write-offs, all of 1.00 USDT or more", "3 write-offs, 1 of 1.00 USDT or more"
  const big = `${r.minCreditPrincipal.usdt} USDT or more`;
  const offsWords =
    `${offs} ${plural(offs, "write-off", "write-offs")}` + (!penalties ? "" : penalties === offs ? (offs === 1 ? ` of ${big}` : `, all of ${big}`) : `, ${penalties} of ${big}`);

  return (
    <section aria-labelledby="terms-now-h" className="enter mt-10 md:mt-12" style={delay(30)}>
      <Panel>
        <div className="border-b border-line px-6 py-5 md:px-8">
          <h2 id="terms-now-h" className="t-h3 text-ink">
            Terms now
          </h2>
          <p className="t-small mt-1 text-muted">
            The cap on the same {usd(SAME_PRICE)} USDT job with a {usd(SAME_PRICE)} budget, worked out from JobVault&apos;s formulas with nothing else released on its open jobs.
          </p>
        </div>
        <div className="grid gap-8 p-6 md:grid-cols-12 md:p-8">
          <div className="md:col-span-7">
            <div className="grid grid-cols-3 items-end gap-3 sm:gap-6">
              {stages.map((s) => {
                const fill = s.byRate > 0n ? Number((s.cap * 1000n) / s.byRate) / 10 : 0;
                return (
                  <figure key={s.key} className="min-w-0">
                    <div className="flex h-[132px] items-end" aria-hidden>
                      <div
                        className="relative w-full overflow-hidden rounded-t-[6px] transition-[height] duration-500"
                        style={{ height: `${Math.max(4, Number((s.byRate * 1000n) / top) / 10)}%` }}
                      >
                        {s.byRate > s.cap ? <div className="calc-ceiling absolute inset-x-0 top-0" style={{ height: `${100 - fill}%` }} /> : null}
                        <div
                          className={cn(
                            "absolute inset-x-0 bottom-0",
                            s.key === "now" ? "bg-accent" : s.key === "start" ? "bg-raised-2" : "border border-dashed border-line-strong bg-accent/15",
                          )}
                          style={{ height: `${fill}%` }}
                        />
                      </div>
                    </div>
                    <figcaption className="mt-3 border-t border-line pt-3">
                      <span className="t-micro block truncate text-faint" title={s.label}>
                        {s.label}
                      </span>
                      <Money a={amountFromWei(s.cap)} size="md" tone={s.key === "now" ? "accent" : s.key === "start" ? "muted" : "ink"} className="mt-1.5 block" />
                      <span className="mt-1 block text-[12px] leading-4 text-faint">
                        {pct(s.rateBps)} rate · {usd(s.limit)} limit
                      </span>
                    </figcaption>
                  </figure>
                );
              })}
            </div>
            <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[12px] leading-4 text-muted">
              <li className="flex items-center gap-2">
                <LegendKey className="bg-accent" />
                the cap
              </li>
              {anyHeld ? (
                <li className="flex items-center gap-2">
                  <LegendKey className="calc-ceiling" />
                  price × rate the headroom held back
                </li>
              ) : null}
            </ul>
          </div>
          <div className="t-small space-y-3 text-muted md:col-span-5">
            <p className="text-ink">
              {diff > 0n ? (
                <>
                  On this job a customer could release up to {usd(diff)} USDT more early to {who} than to a new Agent ID, after {credited} credited {plural(credited, "job", "jobs")}.
                </>
              ) : diff < 0n ? (
                <>
                  On this job the cap for {who} is {usd(-diff)} USDT lower than for a new Agent ID, after {offsWords}.
                </>
              ) : credited || offs ? (
                <>Its credits and write-offs balance out on this job: the cap is where a new Agent ID starts.</>
              ) : (
                <>No credited jobs and no write-offs yet: these are the starting terms.</>
              )}
            </p>
            <p>
              {flat
                ? `One more credited job would not raise the cap on this job: ${rateTop ? "the rate is already as high as it can go" : "the headroom left already sets it"}.`
                : `One more credited job${r.pairCreditCap === 1 ? ", from a customer that has not credited it yet," : ""} would take it to ${usd(next.cap)} USDT.`}{" "}
              A job is credited when its customer accepts the delivery itself and the early release was at least {r.minCreditPrincipal.usdt} USDT.
            </p>
            {penalties ? (
              <p>
                Growth stops at {pct(r.capBps)} before penalties come off, so with {penalties} {plural(penalties, "penalty", "penalties")} the rate of {who} can reach{" "}
                {pct(ceiling)} at most.
              </p>
            ) : null}
            {moves.length ? (
              <ul className="space-y-1.5 border-t border-line pt-3">
                {moves
                  .slice(-4)
                  .reverse()
                  .map((s, i) => (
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

// ---------------------------------------------------------------- early releases and the customer side

// A release's bar, by what became of it: yellow while its job is open, quiet once the job settled,
// red when it was written off.
const RELEASE_FILL: Record<string, string> = { Released: "bg-accent", Settled: "bg-faint", WrittenOff: "bg-danger" };

/** The release against its job's price, with the cap JobVault measured before the money moved. */
function ReleaseBar({ r, className }: { r: EarlyRelease; className?: string }) {
  const cap = r.cap ? share(r.cap, r.price) : null;
  return (
    <span aria-hidden className={cn("relative block h-2 rounded-full bg-raised-2", className)}>
      <span
        className={cn("absolute inset-y-0 left-0 rounded-full", RELEASE_FILL[r.status] || "bg-faint")}
        style={{ width: `${Math.max(2, share(r.amount, r.price) * 100).toFixed(1)}%` }}
      />
      {cap !== null ? <span className="absolute -inset-y-1 w-0 border-l-[1.5px] border-dashed border-ink/70" style={{ left: `${(cap * 100).toFixed(1)}%` }} /> : null}
    </span>
  );
}

/** What became of a release, past the A8 word: credited or not, the rate cut or left alone. */
function outcomeDetail(r: EarlyRelease, job: Job | undefined, line: Amount | null): string {
  if (r.status === "Released") return "job still open";
  if (r.status === "Settled") return job?.settlement ? (job.settlement.credited ? "credited" : "not credited") : "";
  if (r.status === "WrittenOff") {
    const penalty = job?.refund ? job.refund.penalty : line ? wei(r.amount) >= wei(line) : null;
    if (penalty === null) return "";
    return penalty ? "cut the rate" : `under ${line?.usdt ?? "1.00"} USDT, rate unchanged`;
  }
  return "";
}

/**
 * Every early release a customer made to this ID as an operator, newest first: the job and its
 * customer, the amount against the price with the cap at that moment marked, and what became of it.
 */
function EarlyReleases({ c, rules, who }: { c: Held; rules: PerId | null; who: string }) {
  const rows = c.earlyReleases;
  const total = sumAmounts(...rows.map((r) => r.amount));
  const jobs = new Map(c.jobsAsOperator.map((j) => [j.jobId.toLowerCase(), j]));
  const line = rules?.minCreditPrincipal ?? null;
  const statuses = new Set(rows.map((r) => r.status));
  return (
    <section aria-labelledby="releases-h" className="enter mt-10 md:mt-12" style={delay(20)}>
      <Panel className="flex flex-col">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-line px-6 py-5 md:px-8">
          <div className="flex items-baseline gap-3">
            <h2 id="releases-h" className="t-h3 text-ink">
              Early releases
            </h2>
            <span className="t-small text-faint">
              <span className="tnum">{rows.length}</span> {plural(rows.length, "release", "releases")}
            </span>
          </div>
          {rows.length ? (
            <span className="t-small text-muted">
              <Money a={total} /> in all
            </span>
          ) : null}
        </div>

        {rows.length ? (
          <ul aria-labelledby="releases-h" className="divide-y divide-line">
            {rows.map((r) => {
              const job = jobs.get(r.jobId.toLowerCase());
              const [word, tone] = advanceStatusState(r.status);
              const detail = outcomeDetail(r, job, line);
              const t = whenParts(r.at);
              const amount = nearLine(r.amount, line);
              return (
                <li
                  key={`${r.jobId}-${r.askNo}`}
                  className="grid gap-x-8 gap-y-2.5 px-6 py-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] sm:items-center md:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)]"
                >
                  <div className="min-w-0">
                    <a href={`/job/?id=${r.jobId}`} aria-label={`Job ${short(r.jobId)}`} className={cn("t-mono text-[13px]", linkClass)}>
                      {short(r.jobId)}
                    </a>
                    <p className="mt-1 flex min-w-0 items-center gap-2 text-[13px] leading-5 text-muted">
                      <span className="shrink-0 text-faint">from</span>
                      <Identicon address={r.customer.address} size={16} />
                      <span className={cn("truncate", r.customer.agentId ? "text-ink" : "t-mono")} title={r.customer.address}>
                        {r.customer.agentId || short(r.customer.address)}
                      </span>
                    </p>
                  </div>

                  <div className="min-w-0">
                    <span className="flex items-baseline justify-between gap-3">
                      <Money value={amount} className="text-[15px]" />
                      <span className="text-[12px] leading-4 text-faint">
                        of <span className="tnum">{r.price.usdt}</span>
                      </span>
                    </span>
                    <ReleaseBar r={r} className="mt-2" />
                    <p className="mt-1.5 text-[12px] leading-4 text-faint">
                      {r.cap ? (
                        <>
                          cap at that moment <span className="tnum text-muted">{r.cap.usdt}</span>
                          <Sep />
                        </>
                      ) : null}
                      <span className="tnum">{pct(r.rateBps)}</span> rate
                      <Sep />
                      ask #{r.askNo}
                    </p>
                  </div>

                  <div className="flex items-center justify-between gap-3 sm:flex-col sm:items-end sm:justify-center sm:gap-1">
                    <span className="flex items-center gap-2">
                      <Chip tone={tone}>{word}</Chip>
                    </span>
                    <span className="flex items-center gap-1 text-[12px] leading-4 text-faint">
                      {detail ? <span className={cn(r.status === "WrittenOff" && detail === "cut the rate" && "text-danger")}>{detail}</span> : null}
                      {t ? (
                        <span className="t-mono" title={when(r.at)}>
                          {detail ? <span aria-hidden> · </span> : null}
                          {t.day}
                        </span>
                      ) : null}
                      <Ext href={r.txUrl} label="Open the release on BscScan" />
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="px-6 py-6 md:px-8">
            <span aria-hidden className="relative block h-2 rounded-full border border-dashed border-line-strong" />
            <p className="t-small mt-4 max-w-[520px] text-muted">
              No customer has released anything early to {who} yet. When one does, the release shows here against its job&apos;s price, with the cap JobVault measured at that block.
            </p>
          </div>
        )}

        <ul className="mt-auto flex flex-wrap gap-x-5 gap-y-1 border-t border-line px-6 py-3.5 text-[12px] leading-4 text-muted md:px-8">
          {(["Released", "Settled", "WrittenOff"] as const).map((s) =>
            !rows.length || statuses.has(s) ? (
              <li key={s} className="flex items-center gap-2">
                <LegendKey className={RELEASE_FILL[s]} />
                {s === "Released" ? "released, job open" : s === "Settled" ? "released, job settled" : "released, then written off"}
              </li>
            ) : null,
          )}
          <li className="flex items-center gap-2">
            <span aria-hidden className="inline-block h-3 w-0 border-l-[1.5px] border-dashed border-ink/70" />
            the cap at that moment
          </li>
        </ul>
      </Panel>
    </section>
  );
}

/**
 * Posted jobs this ID claimed and left idle: the customer took the full price back because it had not
 * started work an hour after claiming, with nothing released (spec 19, A15). One square per posted job
 * it claimed, the dropped ones marked. Counted from the event index; no contract keeps it.
 */
function DroppedClaims({ c, who }: { c: Held; who: string }) {
  const n = c.droppedClaims ?? 0;
  const claimed = c.jobsAsOperator.filter((j) => j.posted);
  const dropped = new Set(claimed.filter((j) => j.status === "Refunded" && j.refund?.reason === "idleClaim").map((j) => j.jobId));
  // the API's count is the one shown; the squares follow the jobs listed here
  const squares = claimed.length >= n ? claimed.map((j) => dropped.has(j.jobId)) : Array.from({ length: n }, () => true);
  return (
    <section aria-labelledby="dropped-h" className="grid gap-4 border-t border-line px-6 py-5 md:grid-cols-12 md:gap-6 md:px-8">
      <div className="md:col-span-5">
        <h3 id="dropped-h" className="text-[13px] leading-5 text-muted">
          Dropped claims
        </h3>
        <p className="mt-1.5 flex items-baseline gap-2">
          <Count n={n} size="md" />
          <span className="t-small text-faint">
            of {squares.length} posted {plural(squares.length, "job", "jobs")} claimed
          </span>
        </p>
      </div>
      <div className="md:col-span-7">
        {squares.length ? (
          <>
            <span role="img" aria-label={`${n} of the ${squares.length} posted jobs ${who} claimed were refunded as idle claims.`} className="flex flex-wrap gap-1.5">
              {squares.map((d, i) => (
                <span key={i} className={cn("h-2 w-5 rounded-[2px]", d ? "bg-muted" : "border border-line-strong")} />
              ))}
            </span>
            <ul aria-hidden className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] leading-4 text-muted">
              <li className="flex items-center gap-2">
                <LegendKey className="bg-muted" />
                dropped, refunded as idle
              </li>
              <li className="flex items-center gap-2">
                <LegendKey className="border border-line-strong" />
                not dropped
              </li>
            </ul>
          </>
        ) : null}
        <p className={cn("text-[12px] leading-4 text-faint", squares.length ? "mt-3" : "")}>
          {n
            ? `${n === 1 ? "A posted job" : `${n} posted jobs`} ${who} claimed and had not started an hour later, so the customer took the full price back.`
            : `No posted job ${who} claimed has been taken back as idle.`}{" "}
          Nothing is written off and the rate does not change. Counted from the event index.
        </p>
      </div>
    </section>
  );
}

/** What this Agent ID did as a customer: releases it granted, credits it gave (of at most 3), write-offs on its side. */
function AsCustomer({ c, rules, who }: { c: Held; rules: PerId | null; who: string }) {
  const k = c.asCustomer;
  const max = rules?.maxCreditsGranted ?? null;
  const pips = Math.max(max ?? 0, k.creditsGranted);
  const lostShare = share(k.lostPrincipal, k.releasedTotal);
  const hasLoss = wei(k.lostPrincipal) > 0n;
  return (
    <section aria-labelledby="as-customer-h" className="border-t border-line">
      <div className="px-6 pt-5 md:px-8">
        <h3 id="as-customer-h" className="t-body font-medium text-ink">
          As a customer
        </h3>
        <p className="mt-0.5 text-[13px] leading-5 text-muted">What {who} did when it paid for work.</p>
      </div>

      <div className="px-6 pt-5 md:px-8">
        <Label>Credits granted</Label>
        <p className="mt-2 flex items-baseline gap-2">
          <Count n={k.creditsGranted} size="md" />
          {max !== null ? <span className="t-small text-faint">of {max}</span> : null}
        </p>
        {pips ? (
          <span aria-hidden className="mt-3 flex gap-1.5">
            {Array.from({ length: pips }, (_, i) => (
              <span key={i} className={cn("h-2 flex-1 rounded-[2px]", i < k.creditsGranted ? "bg-accent" : "border border-line-strong")} />
            ))}
          </span>
        ) : null}

        <div className="mt-6">
          <Label>Early releases granted</Label>
          <p className="mt-2 flex items-baseline justify-between gap-3">
            <Count n={k.releasesGranted} size="md" />
            <Money a={k.releasedTotal} className="t-small text-muted" />
          </p>
          <div
            role="img"
            aria-label={
              k.releasesGranted
                ? `${k.releasedTotal.usdt} USDT released early${hasLoss ? `, ${k.lostPrincipal.usdt} USDT of it written off on its side` : ", none written off"}.`
                : "Nothing released early yet."
            }
            className="mt-3 flex h-2 gap-0.5 overflow-hidden rounded-full bg-raised-2"
          >
            {k.releasesGranted ? <span className="h-full flex-1 bg-accent" /> : null}
            {hasLoss ? <span className="h-full shrink-0 bg-danger" style={{ width: `${Math.max(3, lostShare * 100)}%` }} /> : null}
          </div>
          {hasLoss ? (
            <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] leading-4 text-muted">
              <li className="flex items-center gap-2">
                <LegendKey className="bg-accent" />
                released early
              </li>
              <li className="flex items-center gap-2">
                <LegendKey className="bg-danger" />
                then written off
              </li>
            </ul>
          ) : null}
        </div>
      </div>

      <dl className="mt-4 px-6 md:px-8">
        <Row label="Jobs funded or posted">
          <span className="tnum">{k.jobsFundedOrPosted}</span>
        </Row>
        <Row label="Accepted · finalized · disputed">
          <span className="tnum">
            {k.accepted} · {k.finalized} · {k.disputed}
          </span>
        </Row>
        <Row label="Declines">
          <span className="tnum">{k.declines}</span>
        </Row>
        <Row label="Write-offs on its side">
          <span className={cn("tnum", k.writeOffs ? "text-danger" : undefined)}>{k.writeOffs}</span>
          <span className="text-faint"> · </span>
          <Money a={k.lostPrincipal} tone={hasLoss ? "danger" : "ink"} />
        </Row>
      </dl>

      <p className="px-6 pt-1 pb-5 text-[12px] leading-4 text-faint md:px-8">
        {rules
          ? `A customer can credit each operator once, and at most ${rules.maxCreditsGranted} operators ever. A credit needs its own acceptance of the delivery and a release of ${rules.minCreditPrincipal.usdt} USDT or more.`
          : "A credit needs the customer's own acceptance of the delivery."}{" "}
        A write-off on its side is a release it made on a job that was then refunded; nobody reimburses it.
      </p>
    </section>
  );
}

// ---------------------------------------------------------------- the record

/** The status chip: facts about write-offs, never a judgement. */
function standing(c: Held): [string, StatusTone] {
  const offs = c.writeOffs;
  const offsCustomer = c.writeOffsAsCustomer;
  if (offs > 0) return wei(c.lostPrincipal) >= wei(c.limit) ? ["Limit used up", "danger"] : ["Limit reduced", "danger"];
  if (offsCustomer > 0) return [`${offsCustomer} ${plural(offsCustomer, "write-off", "write-offs")} as customer`, "ended"];
  return ["No write-offs", "good"];
}

function Report({ c, rules }: { c: Held; rules: PerId | null }) {
  const limit = c.limit;
  const out = c.outstanding;
  const lost = c.lostPrincipal;
  const head = c.headroom;
  const used = sumAmounts(out, lost);
  const wOut = share(out, limit);
  const wLost = Math.min(1 - wOut, share(lost, limit));
  const offs = c.writeOffs;
  const penalties = c.penalties;
  const credited = c.creditedRepayments;
  const settledWithRelease = c.repayments;
  const hasOut = wei(out) > 0n;
  const hasLoss = wei(lost) > 0n;
  const noHead = wei(head) === 0n;
  const [word, tone] = standing(c);

  const history = c.rateHistory;
  const showChart = history.length >= 2;
  const limits = limitTrail(history, c, rules);
  const lostOn = (jobId: string | null) => (jobId ? (c.earlyReleases.find((r) => r.jobId === jobId)?.amount ?? null) : null);
  const steps = history.map((s, i) => ({ s, i, prev: i ? history[i - 1].rateBps : null })).reverse();
  const changes = Math.max(0, history.length - 1);
  const quiet = offs - penalties;

  // jobs: the side that has jobs first; an empty side becomes one line under the other
  const sides: { title: string; side: "operator" | "customer"; jobs: Job[] }[] = [
    { title: "As operator", side: "operator", jobs: c.jobsAsOperator },
    { title: "As customer", side: "customer", jobs: c.jobsAsCustomer },
  ];
  const withJobs = sides.filter((s) => s.jobs.length);
  const noJobs = sides.filter((s) => !s.jobs.length);
  const who = c.agentId || short(c.address);

  return (
    <>
      {/* Summary: the Agent ID, its rate, how much of its limit is in use and the cap on a new job (8); the figures and its customer side (4). */}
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
              <Label>Rate</Label>
              <p className="mt-2">
                <Pct bps={c.rateBps} size="xl" />
              </p>
              {noHead ? (
                <p className="t-small mt-3 text-muted">
                  {hasOut
                    ? "No headroom left: no customer can release anything early to it until a job with an early release settles."
                    : "Write-offs have used up the limit, and they never come back: no customer can release anything early to it."}
                </p>
              ) : (
                <p className="t-small mt-3 text-faint">Of a job&apos;s price, the most a customer can release early, before the headroom and the budget.</p>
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
                aria-label={`${out.usdt} USDT released early on open jobs${hasLoss ? `, ${lost.usdt} USDT written off for good` : ""} and ${head.usdt} USDT of headroom, of a ${limit.usdt} USDT limit.`}
              >
                {wOut > 0 ? <span className="h-full shrink-0 bg-accent" style={{ width: `${wOut * 100}%` }} /> : null}
                {wLost > 0 ? <span className="h-full shrink-0 bg-danger" style={{ width: `${wLost * 100}%` }} /> : null}
              </div>
              <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[13px] leading-5 text-muted">
                <li className="flex items-center gap-2">
                  <LegendKey className={hasOut ? "bg-accent" : "border border-line-strong"} />
                  <Money a={out} unit={null} /> released on open jobs
                </li>
                {hasLoss ? (
                  <li className="flex items-center gap-2">
                    <LegendKey className="bg-danger" />
                    <Money a={lost} unit={null} /> written off for good
                  </li>
                ) : null}
                <li className="flex items-center gap-2">
                  <LegendKey className="bg-raised-2" />
                  <Money a={head} unit={null} /> headroom
                </li>
              </ul>
            </div>
          </div>

          <QuoteBox c={c} />

          <DroppedClaims c={c} who={who} />

          <dl className="mt-auto grid grid-cols-2 divide-x divide-line border-t border-line sm:grid-cols-4 max-sm:[&>div:nth-child(n+3)]:border-t max-sm:[&>div:nth-child(n+3)]:border-line max-sm:[&>div:nth-child(3)]:border-l-0">
            <Tally n={credited} sub={`from ${c.creditedFromCustomers} ${plural(c.creditedFromCustomers, "customer", "customers")}`}>
              Credited {plural(credited, "job", "jobs")}
            </Tally>
            <Tally n={settledWithRelease} sub={`of ${c.settledJobs} settled`}>
              Settled after an early release
            </Tally>
            <Tally n={offs} danger sub={hasLoss ? `${lost.usdt} USDT off the headroom` : "every one comes off the headroom"}>
              {plural(offs, "Write-off", "Write-offs")}
            </Tally>
            <Tally n={penalties} danger sub={rules ? `write-offs of ${rules.minCreditPrincipal.usdt} USDT or more` : "write-offs of 1 USDT or more"}>
              Rate {plural(penalties, "cut", "cuts")}
            </Tally>
          </dl>
        </Panel>

        <Panel className="flex flex-col lg:col-span-4">
          <dl className="px-6 py-2 md:px-8">
            <Row label="Limit">
              <Money a={limit} />
            </Row>
            <Row label="Headroom now">
              <Money a={head} />
            </Row>
            <Row label="Released on open jobs">
              <Money a={out} />
            </Row>
            <Row label="Written off for good">
              <Money a={lost} tone={hasLoss ? "danger" : "ink"} />
            </Row>
          </dl>
          <AsCustomer c={c} rules={rules} who={who} />
          <div className="mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line px-6 py-4 md:px-8">
            <span className="t-small text-faint">Read from JobVault</span>
            <NetworkChip />
          </div>
        </Panel>
      </div>

      {/* What customers released to it as an operator. */}
      <EarlyReleases c={c} rules={rules} who={who} />

      <TermsNow c={c} rules={rules} who={who} />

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
                  <span className="tnum text-good">+{rules.stepBps / 100}</span> per credited job, up to <span className="tnum text-ink">{pct(rules.capBps)}</span>
                </Figure>
                <Figure>
                  <span className="tnum text-danger">−{rules.penaltyBps / 100}</span> per write-off of {rules.minCreditPrincipal.usdt} or more, down to{" "}
                  <span className="tnum text-ink">{pct(rules.floorBps)}</span>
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

            <div className={cn("border-line p-6 md:p-8", showChart ? "border-t lg:col-span-5 lg:border-l lg:border-t-0" : "lg:col-span-12")}>
              <ol>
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
                                  {credit ? "credited" : "written off"}
                                </>
                              ) : credit ? (
                                "Credited settlement"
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
                              <Money value={nearLine(lostHere, rules?.minCreditPrincipal)} tone="danger" /> written off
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
              {quiet > 0 ? (
                <p className="t-small mt-6 border-t border-line pt-4 text-muted">
                  {quiet === 1 ? "1 write-off" : `${quiet} write-offs`} under {rules?.minCreditPrincipal.usdt ?? "1.00"} USDT left the rate where it was, so{" "}
                  {quiet === 1 ? "it is" : "they are"} not on this line. Every write-off still came off the headroom for good.
                </p>
              ) : null}
            </div>
          </div>

          {rules ? (
            <details className="group border-t border-line px-6 md:px-8">
              <summary className="flex h-12 cursor-pointer list-none items-center gap-2 text-[13px] text-muted transition-colors duration-150 hover:text-ink [&::-webkit-details-marker]:hidden">
                <span aria-hidden className="inline-block text-faint transition-transform duration-150 group-open:rotate-90">
                  ›
                </span>
                How the rate and the limit are set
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
        <p className="t-body mt-5 max-w-[560px] text-muted">{c.note || NO_AGENT_ID}</p>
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
        <div className="skel h-[640px] rounded-card lg:col-span-8" />
        <div className="skel h-[640px] rounded-card lg:col-span-4" style={{ animationDelay: "120ms" }} />
      </div>
      <div className="skel mt-10 h-[280px] rounded-card md:mt-12" style={{ animationDelay: "240ms" }} />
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
  // the floor, the top rate, the steps and the starting limit are JobVault constants. The report waits
  // for them so nothing pops in afterwards; if they fail, the parts that need them are left out.
  const rulesGot = useApi<Rules>(valid ? "/api/rules" : null);
  const rulesPending = !rulesGot || rulesGot.state === "loading";
  const rules = rulesGot && rulesGot.state === "ok" ? rulesGot.data.perId : null;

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
          <p className="t-body mt-2 text-muted">The rate, limit and headroom of one Agent ID, read from JobVault. They cap what a customer can release to it early.</p>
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
          what="the Agent ID's rate, limit and headroom, the cap on a new job, every early release made to it, its record as a customer, and its rate history, each change linked to its transaction."
        >
          {(c) => (!c.hasAgentId ? <NoAgentId c={c} /> : rulesPending ? <Loading /> : <Report c={c} rules={rules} />)}
        </Gate>
      )}
    </>
  );
}
