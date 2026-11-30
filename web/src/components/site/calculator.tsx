"use client";

import NumberFlow from "@number-flow/react";
import type { CSSProperties, ReactNode } from "react";
import { useId, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Amount, LimitedBy, Rules } from "@/lib/api";
import { useApi } from "@/lib/api";
import { LIMITED_BY } from "@/lib/negotiation";
import { ActionButton, Button, Count, Micro, Money, Panel, Pct, Section, TwoTone, useHealth } from "@/components/ds";
import { cn } from "@/lib/utils";

// What the record allows: JobVault's own cap formula, worked through in the open. Inputs on the left
// (5 columns), the result as a ledger on the right (7 columns). The only yellow is the cap itself and
// the filled part of the sliders; every other figure is ink.
//
// The contract (contracts/src/JobVault.sol):
//   rate     = max(floor, min(cap, base + step × credited) − penalty × penalties)       advanceRate()
//   limit    = min(maxLimit, starter + limitStep × credited)                              idLimit()
//   headroom = max(0, limit − released on open jobs − lost to write-offs), never refilled idHeadroom()
//   cap      = min(price × rate, headroom, the job's budget)                              _advanceCap()
// The customer can release from nothing up to the cap; it decides. The parameters are read from
// /api/rules when it answers (perId, jobVault.jobPrice), so the page follows the deployed contract;
// the constants below are the source values and the fallback. Floatline charges no protocol fee.

type Params = {
  base: number; // bps
  step: number; // bps per credited settlement
  penalty: number; // bps per penalty (a write-off of 1 USDT or more)
  floor: number; // bps
  cap: number; // bps
  starter: number; // cents
  limitStep: number; // cents of limit per credited settlement (LIMIT_STEP)
  maxLimit: number; // cents
  minAdvance: number; // cents: the smallest ask or release (MIN_ADVANCE)
  minCredit: number; // cents: smaller releases get no credit and no penalty (MIN_CREDIT_PRINCIPAL)
  minPrice: number; // cents: MIN_JOB_PAYMENT
  maxPrice: number; // cents: the job price cap set now
};

const SOURCE: Params = {
  base: 5000,
  step: 500,
  penalty: 1500,
  floor: 3000,
  cap: 8500,
  starter: 180,
  limitStep: 50,
  maxLimit: 1000,
  minAdvance: 10,
  minCredit: 100,
  minPrice: 200,
  maxPrice: 500,
};

const MAX_CREDITED = 7; // 50 + 5 x 7 = 85: the rate reaches its cap here
const MAX_PENALTIES = 4;
const CREDIT_TICKS = [0, 1, 3, 5, 7];
const PRESETS = [
  { label: "New", credited: 0 },
  { label: "1 job", credited: 1 },
  { label: "3 jobs", credited: 3 },
  { label: "7 jobs", credited: 7 },
];

const usdt = (cents: number) => (cents / 100).toFixed(2);
const pctText = (bps: number) => (bps / 100).toFixed(bps % 100 ? 1 : 0);

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
function cents(a: Amount | undefined, fallback: number) {
  const c = Math.round(Number(a?.exact) * 100);
  return Number.isFinite(c) && c > 0 ? c : fallback;
}

function paramsFrom(rules: Rules | null): Params {
  if (!rules) return SOURCE;
  const p = rules.perId;
  const price = rules.jobVault?.jobPrice;
  return {
    base: num(p?.startingRateBps, SOURCE.base),
    step: num(p?.stepBps, SOURCE.step),
    penalty: num(p?.penaltyBps, SOURCE.penalty),
    floor: num(p?.floorBps, SOURCE.floor),
    cap: num(p?.capBps, SOURCE.cap),
    starter: cents(p?.starterLimit, SOURCE.starter),
    limitStep: cents(p?.limitStep, SOURCE.limitStep),
    maxLimit: cents(p?.maxLimit, SOURCE.maxLimit),
    minAdvance: cents(p?.minAdvance, SOURCE.minAdvance),
    minCredit: cents(p?.minCreditPrincipal, SOURCE.minCredit),
    minPrice: cents(price?.min, SOURCE.minPrice),
    maxPrice: cents(price?.max, SOURCE.maxPrice),
  };
}

/**
 * What each write-off is assumed to have lost: 1.00 USDT, the smallest release whose write-off cuts the
 * rate. A loss can never be more than the limit, since nothing above the headroom can be released.
 */
const lossEach = (k: Params) => k.minCredit;

type Inputs = { price: number; budget: number; credited: number; penalties: number };

function work({ price, budget, credited, penalties }: Inputs, k: Params) {
  const grown = Math.min(k.cap, k.base + k.step * credited);
  const raw = grown - k.penalty * penalties;
  const rate = Math.max(k.floor, raw);
  const limit = Math.min(k.maxLimit, k.starter + k.limitStep * credited);
  const lostAll = lossEach(k) * penalties;
  const lost = Math.min(limit, lostAll);
  const headroom = Math.max(0, limit - lost);
  // cap = min(price x rate, headroom, budget), rounded down like the contract.
  const byRate = Math.floor((price * rate) / 10_000);
  const cap = Math.min(byRate, headroom, budget);
  // The API's tie order: budget, then headroom, then rate.
  const by: LimitedBy = cap === budget ? "budget" : cap === headroom ? "headroom" : "rate";
  const askable = cap >= k.minAdvance;
  return { grown, raw, rate, limit, lost, lostCapped: lostAll > limit, headroom, byRate, cap, by, askable };
}
type Result = ReturnType<typeof work>;

function summary(r: Result, price: number) {
  const cap = r.askable ? `up to ${usdt(r.cap)} USDT can be released early` : "no early release is possible";
  return `Rate ${pctText(r.rate)}%. On a ${usdt(price)} USDT job, ${cap}. Headroom ${usdt(r.headroom)} USDT.`;
}

// A real <input type="range">: 6px track in raised with the filled part in accent (a gradient on the
// track, set through --track), a 16px ink thumb with radius 4, and an accent focus ring on the thumb
// only. The input itself is 44px tall so it is easy to hit on a phone.
const RANGE = cn(
  "block h-11 w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-none",
  "[&::-webkit-slider-runnable-track]:h-1.5 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:[background:var(--track)]",
  "[&::-moz-range-track]:h-1.5 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:[background:var(--track)]",
  "[&::-webkit-slider-thumb]:mt-[-5px] [&::-webkit-slider-thumb]:box-border [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-tag [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-line [&::-webkit-slider-thumb]:bg-ink",
  "[&::-moz-range-thumb]:box-border [&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-tag [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-line [&::-moz-range-thumb]:bg-ink",
  "[&:focus-visible::-webkit-slider-thumb]:[outline:2px_solid_var(--color-accent)] [&:focus-visible::-webkit-slider-thumb]:[outline-offset:2px]",
  "[&:focus-visible::-moz-range-thumb]:[outline:2px_solid_var(--color-accent)] [&:focus-visible::-moz-range-thumb]:[outline-offset:2px]",
);

/** Where the centre of a 16px thumb sits for a value, as a CSS length along the track. */
const at = (v: number, min: number, max: number) => `calc(8px + (100% - 16px) * ${max > min ? (v - min) / (max - min) : 0})`;

function Slider({
  id,
  value,
  min,
  max,
  step,
  ticks,
  tickLabel = String,
  onChange,
  describedBy,
  valueText,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  step: number;
  ticks: number[];
  tickLabel?: (t: number) => string;
  onChange: (v: number) => void;
  describedBy: string;
  valueText: string;
}) {
  const track = `linear-gradient(to right, var(--color-accent) 0 ${at(value, min, max)}, var(--color-raised) 0)`;
  return (
    <div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-describedby={describedBy}
        aria-valuetext={valueText}
        className={RANGE}
        style={{ "--track": track } as CSSProperties}
      />
      <div aria-hidden className="relative -mt-2 h-5">
        {ticks.map((t) => {
          // the end labels sit flush with the track's ends, so they never reach past the content edge
          const style: CSSProperties = t <= min ? { left: 0 } : t >= max ? { right: 0 } : { left: at(t, min, max) };
          return (
            <span key={t} className={cn("t-mono absolute top-0 text-[12px] text-faint", t > min && t < max && "-translate-x-1/2")} style={style}>
              {tickLabel(t)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** A 32px square stepper button; the hit area extends to 44px for touch. */
function Step({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled: boolean; children: ReactNode }) {
  return (
    <ActionButton size="sm" aria-label={label} onClick={onClick} disabled={disabled} className="relative w-8 px-0 before:absolute before:-inset-1.5">
      <span aria-hidden className="t-body text-ink">
        {children}
      </span>
    </ActionButton>
  );
}

const OP_WORD: Record<string, string> = { "+": "plus ", "−": "minus ", "=": "equals " };

/**
 * One ledger row, 32px tall: operator, label, value. The label wraps rather than truncates on a
 * narrow phone. The total row sits under a stronger hairline with its value in ink at weight 500.
 * `binds` marks the term that set the cap.
 */
function Row({ op, label, children, total, binds }: { op?: string; label: ReactNode; children: ReactNode; total?: boolean; binds?: boolean }) {
  return (
    <div className={cn("grid min-h-8 grid-cols-[1fr_auto] items-baseline gap-x-4 border-t py-1", total ? "border-line-strong" : "border-line")}>
      <dt className={cn("t-body flex min-w-0 items-baseline", total || binds ? "text-ink" : "text-muted")}>
        <span aria-hidden className="t-mono w-7 shrink-0 text-faint">
          {op}
        </span>
        {op ? <span className="sr-only">{OP_WORD[op] ?? ""}</span> : null}
        <span className="min-w-0">{label}</span>
      </dt>
      <dd className={cn("t-body tnum whitespace-nowrap text-right", total ? "font-medium text-ink" : binds ? "text-ink" : "text-muted")}>
        {binds ? <span className="t-micro mr-2 text-[var(--accent-fg)]">binds</span> : null}
        {children}
      </dd>
    </div>
  );
}

function Points({ n }: { n: number }) {
  return (
    <>
      <Count n={n} tone="muted" />
      <span className="text-faint"> pts</span>
    </>
  );
}

/** A variable named in the assumption sentence. */
const Term = ({ children }: { children: ReactNode }) => <span className="font-medium text-ink">{children}</span>;

/** The demo chain. Its addresses mean nothing on BscScan, so no explorer link is drawn there. */
const LOCAL_CHAIN = 31337;

export function Calculator() {
  const [price, setPrice] = useState(300);
  const [budgetSet, setBudgetSet] = useState<number | null>(null);
  const [credited, setCredited] = useState(0);
  const [penalties, setPenalties] = useState(0);
  const [said, setSaid] = useState("");
  const got = useApi<Rules>("/api/rules");
  const rules = got?.state === "ok" ? got.data : null;
  const health = useHealth();
  const k = paramsFrom(rules);

  // The budget follows the price until it is moved, and can never be above it.
  const p = Math.min(Math.max(price, k.minPrice), k.maxPrice);
  const budget = Math.min(budgetSet ?? p, p);
  const inputs: Inputs = { price: p, budget, credited, penalties };
  const r = work(inputs, k);
  const uid = useId();
  const ids = {
    price: `${uid}-price`,
    priceHint: `${uid}-price-hint`,
    budget: `${uid}-budget`,
    budgetHint: `${uid}-budget-hint`,
    slider: `${uid}-credited`,
    sliderHint: `${uid}-credited-hint`,
    wo: `${uid}-wo`,
    woHint: `${uid}-wo-hint`,
    presets: `${uid}-presets`,
  };

  // Stepper and preset changes are announced once, here; the sliders report through aria-valuetext.
  const set = (next: Partial<Inputs>) => {
    const n = { ...inputs, ...next };
    if (next.credited !== undefined) setCredited(next.credited);
    if (next.penalties !== undefined) setPenalties(next.penalties);
    setSaid(summary(work(n, k), n.price));
  };

  const floor = pctText(k.floor);
  const capPct = pctText(k.cap);
  const rateHeld =
    r.raw < k.floor
      ? `Rate, held at the ${floor}% floor`
      : k.base + k.step * credited > k.cap
        ? `Rate, growth held at the ${capPct}% cap`
        : r.rate === k.cap
          ? `Rate, at the ${capPct}% cap`
          : `Rate, between ${floor}% and ${capPct}%`;
  const capText = r.askable ? `up to ${usdt(r.cap)} USDT early` : "no early release";
  const creditedText = `${credited} credited settlement${credited === 1 ? "" : "s"}, rate ${pctText(r.rate)}%, ${capText}, limit ${usdt(r.limit)} USDT`;
  const fullAt = Math.ceil((k.maxLimit - k.starter) / k.limitStep);
  const each = lossEach(k);
  const heldBack = Math.max(0, Math.min(r.byRate, p) - r.cap);
  const formulaUrl = health && health.chainId !== LOCAL_CHAIN ? rules?.jobVault.url : null;
  const priceTicks = [];
  for (let c = Math.ceil(k.minPrice / 100) * 100; c <= k.maxPrice; c += 100) priceTicks.push(c);

  return (
    <Section id="credit" label="credit-title">
      {/* A 6/6 split header from xl, so the two-tone head sets in two lines; stacked below that. */}
      <header className="grid gap-5 xl:grid-cols-12 xl:gap-6">
        <h2 id="credit-title" className="t-h2 xl:col-span-6">
          <TwoTone a="What the record allows" b="on a job of this price." stack />
        </h2>
        <p className="t-lead max-w-[560px] text-muted xl:col-span-6 xl:col-start-7 xl:self-end">
          JobVault works out a cap for every job from the operator&apos;s Agent ID record: the smallest of the price times its rate, what is
          left of its limit, and the job&apos;s budget. The customer can release up to the cap early, and decides whether to release
          anything.
        </p>
      </header>

      {/* Inputs in columns 1-5, the result in 6-12 from lg; stacked below. On phones the lookup link follows the result. */}
      <div className="mt-12 grid gap-y-12 md:mt-18 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:gap-x-6 lg:gap-y-0">
        <div className="max-w-[560px] lg:col-span-5 lg:row-start-1 lg:max-w-none lg:pr-10">
          <div className="flex items-baseline justify-between gap-4">
            <label htmlFor={ids.price} className="t-body text-ink">
              Job price
            </label>
            <Money value={usdt(p)} className="t-body" />
          </div>
          <p id={ids.priceHint} className="t-small mt-1 text-faint">
            What the customer locks in escrow, from {usdt(k.minPrice)} to {usdt(k.maxPrice)} USDT now.
          </p>
          <div className="mt-2">
            <Slider
              id={ids.price}
              value={p}
              min={k.minPrice}
              max={k.maxPrice}
              step={10}
              ticks={priceTicks}
              tickLabel={(t) => String(t / 100)}
              onChange={setPrice}
              describedBy={ids.priceHint}
              valueText={`${usdt(p)} USDT, ${capText}`}
            />
          </div>

          <div className="mt-6 border-t border-line pt-6">
            <div className="flex items-baseline justify-between gap-4">
              <label htmlFor={ids.budget} className="t-body text-ink">
                Budget for the work
              </label>
              <Money value={usdt(budget)} className="t-body" />
            </div>
            <p id={ids.budgetHint} className="t-small mt-1 text-faint">
              Set by the customer, at most the price. The cap is never above it.
            </p>
            <div className="mt-2">
              <Slider
                id={ids.budget}
                value={budget}
                min={0}
                max={p}
                step={10}
                ticks={[0, p]}
                tickLabel={(t) => usdt(t)}
                onChange={(v) => setBudgetSet(v)}
                describedBy={ids.budgetHint}
                valueText={`${usdt(budget)} USDT budget, ${capText}`}
              />
            </div>
          </div>

          <div className="mt-6 border-t border-line pt-6">
            <p id={ids.presets} className="t-micro text-faint">
              Operator&apos;s record
            </p>
            <div role="group" aria-labelledby={ids.presets} className="mt-3 inline-flex h-10 items-center gap-1 rounded-ctl border border-line p-1">
              {PRESETS.map((pr) => {
                const on = credited === pr.credited && penalties === 0;
                return (
                  <button
                    key={pr.label}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set({ credited: pr.credited, penalties: 0 })}
                    className={cn(
                      "t-small relative h-8 rounded-tag border px-3 transition-colors duration-150 before:absolute before:inset-x-0 before:-inset-y-1.5",
                      on ? "border-line-strong bg-raised text-ink" : "border-transparent text-muted hover:text-ink",
                    )}
                  >
                    {pr.label}
                  </button>
                );
              })}
            </div>

            <div className="mt-6 flex items-baseline justify-between gap-4">
              <label htmlFor={ids.slider} className="t-body text-ink">
                Credited settlements
              </label>
              <Count n={credited} className="t-body" />
            </div>
            <p id={ids.sliderHint} className="t-small mt-1 text-faint">
              +{pctText(k.step)} points and +{usdt(k.limitStep)} USDT of limit each. One per customer, on a release of {usdt(k.minCredit)} USDT or
              more that the customer accepted.
            </p>
            <div className="mt-2">
              <Slider
                id={ids.slider}
                value={credited}
                min={0}
                max={MAX_CREDITED}
                step={1}
                ticks={CREDIT_TICKS}
                onChange={setCredited}
                describedBy={ids.sliderHint}
                valueText={creditedText}
              />
            </div>
          </div>

          <div className="mt-6 flex items-center justify-between gap-6 border-t border-line pt-6">
            <div>
              <p id={ids.wo} className="t-body text-ink">
                Write-offs of {usdt(k.minCredit)} or more
              </p>
              <p id={ids.woHint} className="t-small mt-1 text-faint">
                −{pctText(k.penalty)} points each. Every write-off, of any size, comes off the limit for good.
              </p>
            </div>
            <div role="group" aria-labelledby={ids.wo} aria-describedby={ids.woHint} className="flex shrink-0 items-center gap-1">
              <Step label="One write-off fewer" onClick={() => set({ penalties: Math.max(0, penalties - 1) })} disabled={penalties <= 0}>
                −
              </Step>
              <output className="t-body w-8 text-center text-ink">
                <Count n={penalties} />
              </output>
              <Step label="One write-off more" onClick={() => set({ penalties: Math.min(MAX_PENALTIES, penalties + 1) })} disabled={penalties >= MAX_PENALTIES}>
                +
              </Step>
            </div>
          </div>
        </div>

        <Panel className="overflow-hidden lg:col-span-7 lg:col-start-6 lg:row-span-2 lg:row-start-1">
          {/* The answer first: the most the customer could release early on this job, as a figure and as a share of the price. */}
          <div className="flow-stage border-b border-line p-6 md:p-8">
            <div className="flex items-baseline justify-between gap-4">
              <Micro>On a {usdt(p)} USDT job</Micro>
              {formulaUrl ? (
                <a
                  href={formulaUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="JobVault formula: the contract on the block explorer"
                  className="t-micro inline-flex items-center gap-1 text-faint transition-colors duration-150 hover:text-ink"
                >
                  JobVault formula
                  <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5" />
                </a>
              ) : (
                <Micro>JobVault formula</Micro>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
              <p className="flex items-baseline gap-3 leading-none">
                {r.askable ? (
                  <>
                    <span className="sr-only">Up to {usdt(r.cap)} USDT can be released early</span>
                    <NumberFlow
                      aria-hidden
                      value={r.cap / 100}
                      format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                      className="num-hero text-[64px] font-normal leading-none tracking-[-0.035em] text-accent tabular-nums md:text-[88px]"
                    />
                    <span aria-hidden className="text-[18px] text-faint md:text-[22px]">
                      USDT
                    </span>
                  </>
                ) : (
                  <span className="text-[44px] leading-none tracking-[-0.03em] text-ink md:text-[64px]">No ask possible</span>
                )}
              </p>
              <p className="flex items-center gap-2 pb-1.5 md:pb-3">
                <span className="t-small text-muted">{r.askable ? "the most it can release early," : "the cap,"}</span>
                <span className="rounded-full border border-line-strong bg-bg px-2.5 py-1 text-[13px] leading-none text-ink">{LIMITED_BY[r.by].tag}</span>
              </p>
            </div>

            {/* The job's price as one bar: the cap, what the rate alone would have allowed on top, and the rest. */}
            <div className="mt-7" aria-hidden>
              <div className="flex h-3 overflow-hidden rounded-full bg-raised-2">
                <span className="h-full bg-accent transition-[width] duration-500 ease-out" style={{ width: `${(r.cap / p) * 100}%` }} />
                <span className="calc-held h-full transition-[width] duration-500 ease-out" style={{ width: `${(heldBack / p) * 100}%` }} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] leading-5 text-muted">
                <span className="flex items-center gap-2">
                  <span className="size-2 rounded-[2px] bg-accent" />
                  up to <span className="tnum text-ink">{usdt(r.cap)}</span> early
                </span>
                {heldBack > 0 ? (
                  <span className="flex items-center gap-2">
                    <span className="calc-held size-2 rounded-[2px]" />
                    <span className="tnum text-ink">{usdt(heldBack)}</span> held back by the {r.by}
                  </span>
                ) : null}
                <span className="flex items-center gap-2">
                  <span className="size-2 rounded-[2px] bg-raised-2 ring-1 ring-inset ring-line-strong" />
                  <span className="tnum text-ink">{usdt(p - r.cap - heldBack)}</span> only at settlement
                </span>
              </div>
            </div>

            <p className="t-small mt-5 text-pretty text-faint">
              <span className="tnum">
                {usdt(p)} × {pctText(r.rate)}% = {usdt(r.byRate)}
              </span>
              {r.by === "headroom" ? (
                <>
                  , held to the <span className="tnum whitespace-nowrap text-muted">{usdt(r.headroom)} USDT</span> left of the limit
                </>
              ) : r.by === "budget" ? (
                <>
                  , held to the <span className="tnum whitespace-nowrap text-muted">{usdt(budget)} USDT</span> budget
                </>
              ) : null}
              {r.askable ? (
                <>. The customer decides whether to release any of it, and can release part. Whatever it releases now is not paid again at settlement.</>
              ) : (
                <>
                  . The contract takes no ask under <span className="tnum">{usdt(k.minAdvance)}</span> USDT.
                </>
              )}
              {r.askable && r.cap < k.minCredit ? <> A release under {usdt(k.minCredit)} USDT adds no credit.</> : null}
            </p>
          </div>

          {/* The three terms of the cap, then how the rate and the headroom behind them are worked out. */}
          <div className="border-b border-line p-6 md:p-8">
            <Micro>The cap is the smallest of</Micro>
            <dl className="mt-3">
              <Row label={<>Price × rate</>} binds={r.by === "rate"}>
                <Money value={usdt(r.byRate)} tone={r.by === "rate" ? "ink" : "muted"} live />
              </Row>
              <Row label="Headroom, what is left of the limit" binds={r.by === "headroom"}>
                <Money value={usdt(r.headroom)} tone={r.by === "headroom" ? "ink" : "muted"} live />
              </Row>
              <Row label="The job's budget" binds={r.by === "budget"}>
                <Money value={usdt(budget)} tone={r.by === "budget" ? "ink" : "muted"} live />
              </Row>
              <Row op="=" label="Cap" total>
                <Money value={usdt(r.cap)} live />
              </Row>
            </dl>
          </div>

          <div className="grid md:grid-cols-2">
            <div className="p-6 md:p-8 md:pr-6">
              <Micro>Rate</Micro>
              <dl className="mt-3">
                <Row label="Base rate">
                  <Pct bps={k.base} tone="muted" />
                </Row>
                <Row op="+" label={<>Credited ×&nbsp;{credited}</>}>
                  <Points n={(r.grown - k.base) / 100} />
                </Row>
                <Row op="−" label={<>Write-offs ×&nbsp;{penalties}</>}>
                  <Points n={(k.penalty * penalties) / 100} />
                </Row>
                <Row op="=" label={rateHeld} total>
                  <Pct bps={r.rate} />
                </Row>
              </dl>
            </div>
            <div className="border-t border-line p-6 md:border-l md:border-t-0 md:p-8 md:pl-6">
              <Micro>Headroom</Micro>
              <dl className="mt-3">
                <Row
                  label={
                    <>
                      Limit{" "}
                      <span className="tnum whitespace-nowrap text-faint">
                        {usdt(k.starter)} + {usdt(k.limitStep)} × {credited}
                      </span>
                    </>
                  }
                >
                  <Money value={usdt(r.limit)} tone="muted" live />
                </Row>
                <Row
                  op="−"
                  label={
                    penalties ? (
                      <>
                        Lost ×&nbsp;{penalties}
                        <span className="whitespace-nowrap text-faint">{r.lostCapped ? ", the whole limit" : ` at ${usdt(each)} each`}</span>
                      </>
                    ) : (
                      "Lost to write-offs"
                    )
                  }
                >
                  <Money value={usdt(r.lost)} tone="muted" live />
                </Row>
                <Row op="=" label="Headroom" total>
                  <Money value={usdt(r.headroom)} live />
                </Row>
              </dl>
            </div>
          </div>

          <div className="border-t border-line px-6 py-5 md:px-8">
            {credited === MAX_CREDITED && r.limit < k.maxLimit ? (
              <p className="t-small mb-2 text-pretty text-faint">
                The rate stops growing here. The limit keeps rising {usdt(k.limitStep)} per credited settlement, up to{" "}
                <span className="whitespace-nowrap">
                  <span className="tnum text-muted">{usdt(k.maxLimit)} USDT</span> at {fullAt}.
                </span>
              </p>
            ) : null}
            <p className="t-small text-pretty text-faint">
              Assumes <Term>nothing else released to the Agent ID</Term> on a job still open
              {penalties ? (
                <>
                  {" "}
                  and <Term>{usdt(each)} USDT lost on each write-off</Term>, the smallest that cuts the rate
                </>
              ) : null}
              . Floatline charges no protocol fee; each user pays BSC network gas.
              <sup className="ml-0.5 leading-none">
                <a
                  href="#note-2"
                  aria-label="Note 2: rates and limits come from a formula in the contract"
                  className="t-mono relative text-[11px] text-muted underline decoration-line-strong underline-offset-2 transition-colors duration-150 hover:text-ink after:absolute after:-inset-x-2.5 after:-inset-y-1.5 after:content-[''] pointer-coarse:after:-inset-x-5 pointer-coarse:after:-inset-y-4"
                >
                  2
                </a>
              </sup>
            </p>
          </div>

          <p className="sr-only" aria-live="polite">
            {said}
          </p>
        </Panel>

        <div className="-mt-6 lg:col-span-5 lg:row-start-2 lg:mt-0 lg:self-end lg:pb-8 lg:pr-10">
          <Button variant="link" href="/credit/">
            Look up an Agent ID&apos;s record by address
          </Button>
        </div>
      </div>
    </Section>
  );
}
