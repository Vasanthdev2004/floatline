"use client";

import NumberFlow from "@number-flow/react";
import type { CSSProperties, ReactNode } from "react";
import { useId, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Amount, Pool } from "@/lib/api";
import { useApi } from "@/lib/api";
import { ActionButton, Button, Count, Micro, Money, Panel, Pct, Roll, Section, TwoTone } from "@/components/ds";
import { cn } from "@/lib/utils";

// The credit calculator: FloatPool's own formula, worked through in the open. Inputs on the left
// (5 columns), the result as a ledger on the right (7 columns). The only yellow is the filled part
// of the slider and its focus ring; every result figure is ink.
//
// The contract (contracts/src/FloatPool.sol):
//   rate     = clamp(base + step x credited - penalty x writeOffs, floor, cap)      advanceRate()
//   limit    = min(maxLimit, starter + limitStep x credited)                         idLimit()
//   headroom = max(0, limit - outstanding - lost to write-offs), never refilled      idHeadroom()
//   advance  = min(price x rate, headroom, maxAdvance, budget), none under minAdvance  _quote()
// The rate and limit parameters are read from /api/pool when it answers (floatPool.perId), so the
// page follows the deployed contract; the constants below are the source values and the fallback.

type Params = {
  base: number; // bps
  step: number; // bps per credited repayment
  penalty: number; // bps per write-off
  floor: number; // bps
  cap: number; // bps
  fee: number; // bps of the advance, repaid with it
  starter: number; // cents
  limitStep: number; // cents of limit per credited repayment (LIMIT_STEP)
  maxLimit: number; // cents
  maxAdvance: number; // cents: the pilot's cap on one advance
  minAdvance: number; // cents: _quote reverts below this (MIN_ADVANCE)
  minCredit: number; // cents: smaller advances earn no credit (MIN_CREDIT_PRINCIPAL)
};

const SOURCE: Params = {
  base: 5000,
  step: 500,
  penalty: 1500,
  floor: 3000,
  cap: 8500,
  fee: 200,
  starter: 180,
  limitStep: 50,
  maxLimit: 1000,
  maxAdvance: 200,
  minAdvance: 10,
  minCredit: 100,
};

const PRICE_CENTS = 300; // a 3.00 USDT job (jobs are 2 to 5 USDT)
const MAX_CREDITED = 7; // 50 + 5 x 7 = 85: the rate reaches its cap here
const MAX_WRITE_OFFS = 4;
const TICKS = [0, 1, 3, 5, 7];
const PRESETS = [
  { label: "New", credited: 0 },
  { label: "1 job", credited: 1 },
  { label: "3 jobs", credited: 3 },
  { label: "7 jobs", credited: 7 },
];

const usdt = (cents: number) => (cents / 100).toFixed(2);
const pctText = (bps: number) => (bps / 100).toFixed(bps % 100 ? 1 : 0);

/** Milli-USDT as text: three decimals, or two when the third is zero ("0.033", "0.04"). */
function milli(m: number) {
  const s = (m / 1000).toFixed(3);
  return s.endsWith("0") ? s.slice(0, -1) : s;
}

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
function cents(a: Amount | undefined, fallback: number) {
  const c = Math.round(Number(a?.exact) * 100);
  return Number.isFinite(c) && c > 0 ? c : fallback;
}

function paramsFrom(pool: Pool | null): Params {
  if (!pool) return SOURCE;
  const f = pool.floatPool;
  const p = f.perId;
  return {
    base: num(p?.startingRateBps, SOURCE.base),
    step: num(p?.stepBps, SOURCE.step),
    penalty: num(p?.penaltyBps, SOURCE.penalty),
    floor: num(p?.floorBps, SOURCE.floor),
    cap: num(p?.capBps, SOURCE.cap),
    fee: num(p?.feeBps, SOURCE.fee),
    starter: cents(p?.starterLimit, SOURCE.starter),
    limitStep: cents(p?.limitStep, SOURCE.limitStep),
    maxLimit: cents(p?.maxLimit, SOURCE.maxLimit),
    maxAdvance: cents(f.caps?.maxAdvance, SOURCE.maxAdvance),
    minAdvance: cents(p?.minAdvance, SOURCE.minAdvance),
    minCredit: cents(p?.minCreditPrincipal, SOURCE.minCredit),
  };
}

/**
 * What each write-off is assumed to have lost: the advance a new Agent ID gets on this job
 * (3.00 x 50% = 1.50 USDT). A loss can never be more than the limit, since no advance is larger
 * than the headroom.
 */
const lossEach = (k: Params) => Math.min(Math.floor((PRICE_CENTS * k.base) / 10_000), k.starter, k.maxAdvance);

function work(credited: number, writeOffs: number, k: Params) {
  const raw = k.base + k.step * credited - k.penalty * writeOffs;
  const rate = Math.min(k.cap, Math.max(k.floor, raw));
  const limit = Math.min(k.maxLimit, k.starter + k.limitStep * credited);
  const lostAll = lossEach(k) * writeOffs;
  const lost = Math.min(limit, lostAll);
  const headroom = Math.max(0, limit - lost);
  // P = min(price x rate, headroom, maxAdvance), rounded down like the contract.
  const byRate = Math.floor((PRICE_CENTS * rate) / 10_000);
  const p = Math.min(byRate, headroom, k.maxAdvance);
  const binds: "rate" | "cap" | "headroom" = p === byRate ? "rate" : p === k.maxAdvance ? "cap" : "headroom";
  const advance = p >= k.minAdvance ? p : 0;
  const feeMilli = Math.floor((advance * 10 * k.fee) / 10_000);
  return { raw, rate, limit, lost, lostCapped: lostAll > limit, headroom, byRate, advance, binds, feeMilli };
}
type Result = ReturnType<typeof work>;

function summary(r: Result) {
  const adv = r.advance ? `${usdt(r.advance)} USDT advanced` : "no advance";
  return `Advance rate ${pctText(r.rate)}%. On a ${usdt(PRICE_CENTS)} USDT job, ${adv}. Headroom ${usdt(r.headroom)} USDT.`;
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
const at = (v: number) => `calc(8px + (100% - 16px) * ${v / MAX_CREDITED})`;

function Slider({ id, value, onChange, describedBy, valueText }: { id: string; value: number; onChange: (v: number) => void; describedBy: string; valueText: string }) {
  const track = `linear-gradient(to right, var(--color-accent) 0 ${at(value)}, var(--color-raised) 0)`;
  return (
    <div>
      <input
        id={id}
        type="range"
        min={0}
        max={MAX_CREDITED}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-describedby={describedBy}
        aria-valuetext={valueText}
        className={RANGE}
        style={{ "--track": track } as CSSProperties}
      />
      <div aria-hidden className="relative -mt-2 h-5">
        {TICKS.map((t) => (
          <span key={t} className="t-mono absolute top-0 -translate-x-1/2 text-[12px] text-faint" style={{ left: at(t) }}>
            {t}
          </span>
        ))}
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
 */
function Row({ op, label, children, total }: { op?: string; label: ReactNode; children: ReactNode; total?: boolean }) {
  return (
    <div className={cn("grid min-h-8 grid-cols-[1fr_auto] items-baseline gap-x-4 border-t py-1", total ? "border-line-strong" : "border-line")}>
      <dt className={cn("t-body flex min-w-0 items-baseline", total ? "text-ink" : "text-muted")}>
        <span aria-hidden className="t-mono w-7 shrink-0 text-faint">
          {op}
        </span>
        {op ? <span className="sr-only">{OP_WORD[op]}</span> : null}
        <span className="min-w-0">{label}</span>
      </dt>
      <dd className={cn("t-body tnum whitespace-nowrap text-right", total ? "font-medium text-ink" : "text-muted")}>{children}</dd>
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

export function Calculator() {
  const [credited, setCredited] = useState(1);
  const [writeOffs, setWriteOffs] = useState(0);
  const [said, setSaid] = useState("");
  const got = useApi<Pool>("/api/pool");
  const pool = got?.state === "ok" ? got.data : null;
  const k = paramsFrom(pool);

  const r = work(credited, writeOffs, k);
  const uid = useId();
  const ids = { slider: `${uid}-credited`, sliderHint: `${uid}-credited-hint`, wo: `${uid}-wo`, woHint: `${uid}-wo-hint`, presets: `${uid}-presets` };

  // Stepper and preset changes are announced once, here; the slider reports through aria-valuetext.
  const set = (c: number, w: number) => {
    setCredited(c);
    setWriteOffs(w);
    setSaid(summary(work(c, w, k)));
  };

  const floor = pctText(k.floor);
  const cap = pctText(k.cap);
  const held =
    r.raw > k.cap ? `Rate, held at the ${cap}% cap` : r.raw === k.cap ? `Rate, at the ${cap}% cap` : r.raw < k.floor ? `Rate, held at the ${floor}% floor` : r.raw === k.floor ? `Rate, at the ${floor}% floor` : `Rate, held between ${floor}% and ${cap}%`;
  const atCap = r.rate === k.cap;
  const valueText = `${credited} credited repayment${credited === 1 ? "" : "s"}, advance rate ${pctText(r.rate)}%${atCap ? " (cap)" : ""}, ${
    r.advance ? `${usdt(r.advance)} USDT advanced` : "no advance"
  }, limit ${usdt(r.limit)} USDT`;
  const fullAt = Math.ceil((k.maxLimit - k.starter) / k.limitStep);
  const each = lossEach(k);

  return (
    <Section id="credit" label="credit-title">
      {/* A 6/6 split header from xl, so the two-tone head sets in two lines; stacked below that. */}
      <header className="grid gap-5 xl:grid-cols-12 xl:gap-6">
        <h2 id="credit-title" className="t-h2 xl:col-span-6">
          <TwoTone a="Credit follows the Agent ID." b="Not the wallet." stack />
        </h2>
        <p className="t-lead max-w-[560px] text-muted xl:col-span-6 xl:col-start-7 xl:self-end">
          FloatPool sets the rate and limit by formula, per Agent ID. Each advance of 1.00 USDT or more that a new customer accepts raises them. A write-off lowers the rate.
          Its loss is never lent again.
        </p>
      </header>

      {/* Inputs in columns 1-5, the result in 6-12 from lg; stacked below. On phones the lookup link follows the result. */}
      <div className="mt-12 grid gap-y-12 md:mt-18 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:gap-x-6 lg:gap-y-0">
        <div className="max-w-[560px] lg:col-span-5 lg:row-start-1 lg:max-w-none lg:pr-10">
          <p id={ids.presets} className="t-micro text-faint">
            Start from
          </p>
          <div role="group" aria-labelledby={ids.presets} className="mt-3 inline-flex h-10 items-center gap-1 rounded-ctl border border-line p-1">
            {PRESETS.map((p) => {
              const on = credited === p.credited && writeOffs === 0;
              return (
                <button
                  key={p.label}
                  type="button"
                  aria-pressed={on}
                  onClick={() => set(p.credited, 0)}
                  className={cn(
                    "t-small relative h-8 rounded-tag border px-3 transition-colors duration-150 before:absolute before:inset-x-0 before:-inset-y-1.5",
                    on ? "border-line-strong bg-raised text-ink" : "border-transparent text-muted hover:text-ink",
                  )}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <div className="mt-8 border-t border-line pt-6">
            <div className="flex items-baseline justify-between gap-4">
              <label htmlFor={ids.slider} className="t-body text-ink">
                Credited repayments
              </label>
              <Count n={credited} className="t-body" />
            </div>
            <p id={ids.sliderHint} className="t-small mt-1 text-faint">
              +{pctText(k.step)} points and +{usdt(k.limitStep)} USDT of limit each. One per customer, on advances of {usdt(k.minCredit)} USDT or more.
            </p>
            <div className="mt-2">
              <Slider id={ids.slider} value={credited} onChange={setCredited} describedBy={ids.sliderHint} valueText={valueText} />
            </div>
          </div>

          <div className="mt-6 flex items-center justify-between gap-6 border-t border-line pt-6">
            <div>
              <p id={ids.wo} className="t-body text-ink">
                Write-offs
              </p>
              <p id={ids.woHint} className="t-small mt-1 text-faint">
                −{pctText(k.penalty)} points each. The lost amount comes off what the ID can still borrow, for good.
              </p>
            </div>
            <div role="group" aria-labelledby={ids.wo} aria-describedby={ids.woHint} className="flex shrink-0 items-center gap-1">
              <Step label="One write-off fewer" onClick={() => set(credited, Math.max(0, writeOffs - 1))} disabled={writeOffs <= 0}>
                −
              </Step>
              <output className="t-body w-8 text-center text-ink">
                <Count n={writeOffs} />
              </output>
              <Step label="One write-off more" onClick={() => set(credited, Math.min(MAX_WRITE_OFFS, writeOffs + 1))} disabled={writeOffs >= MAX_WRITE_OFFS}>
                +
              </Step>
            </div>
          </div>
        </div>

        <Panel className="overflow-hidden lg:col-span-7 lg:col-start-6 lg:row-span-2 lg:row-start-1">
          {/* The answer first: what the pool would advance on one job, as a figure and as a share of the price. */}
          <div className="flow-stage border-b border-line p-6 md:p-8">
            <div className="flex items-baseline justify-between gap-4">
              <Micro>
                On a {usdt(PRICE_CENTS)} USDT job
              </Micro>
              {pool?.floatPool.url ? (
                <a
                  href={pool.floatPool.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="FloatPool formula: the contract on the block explorer"
                  className="t-micro inline-flex items-center gap-1 text-faint transition-colors duration-150 hover:text-ink"
                >
                  FloatPool formula
                  <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5" />
                </a>
              ) : (
                <Micro>FloatPool formula</Micro>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
              <p className="flex items-baseline gap-3 leading-none">
                {r.advance ? (
                  <>
                    <span className="sr-only">{usdt(r.advance)} USDT advanced</span>
                    <NumberFlow
                      aria-hidden
                      value={r.advance / 100}
                      format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                      className="num-hero text-[64px] font-normal leading-none tracking-[-0.035em] text-accent tabular-nums md:text-[88px]"
                    />
                    <span aria-hidden className="text-[18px] text-faint md:text-[22px]">
                      USDT
                    </span>
                  </>
                ) : (
                  <span className="text-[44px] leading-none tracking-[-0.03em] text-ink md:text-[64px]">No advance</span>
                )}
              </p>
              <p className="flex items-center gap-2 pb-1.5 md:pb-3">
                <span className="t-small text-muted">{r.advance ? "advanced at a rate of" : "rate"}</span>
                <span className="rounded-full border border-line-strong bg-bg px-2.5 py-1 text-[14px] leading-none text-ink">
                  <Pct bps={r.rate} live />
                </span>
                {r.binds === "cap" ? <span className="t-micro rounded-tag border border-line px-1.5 py-0.5 text-faint">Pilot cap</span> : null}
              </p>
            </div>

            {/* The job's price as one bar: the advance, what the rate alone would have added, and the rest. */}
            <div className="mt-7" aria-hidden>
              <div className="flex h-3 overflow-hidden rounded-full bg-raised-2">
                <span className="h-full bg-accent transition-[width] duration-500 ease-out" style={{ width: `${(r.advance / PRICE_CENTS) * 100}%` }} />
                <span
                  className="calc-held h-full transition-[width] duration-500 ease-out"
                  style={{ width: `${(Math.max(0, Math.min(r.byRate, PRICE_CENTS) - r.advance) / PRICE_CENTS) * 100}%` }}
                />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] leading-5 text-muted">
                <span className="flex items-center gap-2">
                  <span className="size-2 rounded-[2px] bg-accent" />
                  <span className="tnum text-ink">{usdt(r.advance)}</span> advanced
                </span>
                {r.byRate > r.advance ? (
                  <span className="flex items-center gap-2">
                    <span className="calc-held size-2 rounded-[2px]" />
                    <span className="tnum text-ink">{usdt(Math.min(r.byRate, PRICE_CENTS) - r.advance)}</span> held back
                  </span>
                ) : null}
                <span className="flex items-center gap-2">
                  <span className="size-2 rounded-[2px] bg-raised-2 ring-1 ring-inset ring-line-strong" />
                  <span className="tnum text-ink">{usdt(PRICE_CENTS - Math.max(r.advance, Math.min(r.byRate, PRICE_CENTS)))}</span> stays in escrow
                </span>
              </div>
            </div>

            <p className="t-small mt-5 text-pretty text-faint">
              <span className="tnum">
                {usdt(PRICE_CENTS)} × {pctText(r.rate)}% = {usdt(r.byRate)}
              </span>
              {r.binds === "cap" ? (
                <>
                  , held to the <span className="tnum whitespace-nowrap text-muted">{usdt(k.maxAdvance)} USDT</span> the pilot allows on one advance
                </>
              ) : r.binds === "headroom" ? (
                writeOffs ? (
                  <>
                    , held to the <span className="tnum whitespace-nowrap text-muted">{usdt(r.headroom)} USDT</span> of headroom left after write-offs
                  </>
                ) : (
                  <>
                    , held to the <span className="tnum whitespace-nowrap text-muted">{usdt(r.limit)} USDT</span> limit
                  </>
                )
              ) : null}
              {r.advance ? (
                <>
                  . Repaid first, with a <span className="tnum whitespace-nowrap text-muted">{milli(r.feeMilli)} USDT</span> fee ({pctText(k.fee)}%), when the job settles.
                </>
              ) : (
                <>
                  . The contract makes no advance under <span className="tnum">{usdt(k.minAdvance)}</span> USDT.
                </>
              )}
              {r.advance && r.advance < k.minCredit ? <> Under {usdt(k.minCredit)} USDT, so this job would not earn credit.</> : null}
            </p>
          </div>

          {/* How the two numbers behind it are worked out: the rate and the room left under the limit. */}
          <div className="grid md:grid-cols-2">
            <div className="p-6 md:p-8 md:pr-6">
              <Micro>Advance rate</Micro>
              <dl className="mt-3">
                <Row label="Base rate">
                  <Pct bps={k.base} tone="muted" />
                </Row>
                <Row op="+" label={<>Credited ×&nbsp;{credited}</>}>
                  <Points n={(k.step * credited) / 100} />
                </Row>
                <Row op="−" label={<>Write-offs ×&nbsp;{writeOffs}</>}>
                  <Points n={(k.penalty * writeOffs) / 100} />
                </Row>
                <Row op="=" label={held} total>
                  <Pct bps={r.rate} />
                </Row>
              </dl>
            </div>
            <div className="border-t border-line p-6 md:border-l md:border-t-0 md:p-8 md:pl-6">
              <Micro>Room under the limit</Micro>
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
                    writeOffs ? (
                      <>
                        Lost ×&nbsp;{writeOffs}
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
                The rate stops at its cap here. The limit keeps rising {usdt(k.limitStep)} per credited repayment, up to{" "}
                <span className="whitespace-nowrap">
                  <span className="tnum text-muted">{usdt(k.maxLimit)} USDT</span> at {fullAt}.
                </span>
              </p>
            ) : null}
            <p className="t-small text-pretty text-faint">
              Assumes <Term>no other open advance</Term> on the Agent ID
              {writeOffs ? (
                <>
                  , <Term>{usdt(each)} USDT lost on each write-off</Term> (what a new Agent ID is advanced on a {usdt(PRICE_CENTS)} job)
                </>
              ) : null}
              , a <Term>job budget</Term> that covers the advance and <Term>room in the pool</Term>.
              <sup className="ml-0.5 leading-none">
                <a href="#note-2" aria-label="Note 2: rates and limits come from a formula in the FloatPool contract" className="t-mono relative text-[11px] text-muted underline decoration-line-strong underline-offset-2 transition-colors duration-150 hover:text-ink after:absolute after:-inset-x-2.5 after:-inset-y-1.5 after:content-[''] pointer-coarse:after:-inset-x-5 pointer-coarse:after:-inset-y-4">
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
            Look up an Agent ID&apos;s credit by address
          </Button>
        </div>
      </div>
    </Section>
  );
}
