"use client";

import { Fragment, type ReactNode } from "react";
import { Count, Money, useHealth } from "@/components/ds";
import type { Amount, Problem, Stats } from "@/lib/api";
import { ago, networkName, useApi, useNow } from "@/lib/api";
import { cn } from "@/lib/utils";

// Live totals: one strip under the hero, framed by hairlines on the page background. Four cells on the
// 12-column grid (two by two below lg). Every figure is read from /api/stats; nothing is typed in.
// Under "Released early" a thin bar splits that total by how each release ended: settled, still on
// an open job, or written off. The values render final on first paint and only digits that change on
// a later refresh roll. Loading, waiting and loaded all keep the same four labelled cells, the same
// foot under each and the same source line slot, so the strip never changes height when the state does.

const CELLS = [
  { label: "In escrow now", usdt: true },
  { label: "Released early", usdt: true },
  { label: "Jobs accepted", usdt: false },
  { label: "Written off", usdt: true },
] as const;

// Hairlines between the cells. Each cell's text starts on its grid column (1, 4, 7, 10 on desktop). The
// rule runs from the strip's top hairline to its bottom one: on desktop it sits on the edge of the column
// before (24px of air before the text), on phones in the middle of the 24px gutter.
const V = "before:absolute before:inset-y-0 before:-left-3 before:w-px before:bg-line lg:before:-left-6";
const V_LG = "lg:before:absolute lg:before:inset-y-0 lg:before:-left-6 lg:before:w-px lg:before:bg-line";
const H = "after:absolute after:top-0 after:h-px after:bg-line lg:after:hidden";
const RULES = [
  "",
  V,
  cn(V_LG, H, "after:left-0 after:-right-3"),
  cn(V, H, "after:-left-3 after:right-0"),
];

const STRIP = "grid grid-cols-2 gap-x-6 border-y border-line lg:grid-cols-12";

// The source line wraps to two lines on phones and fits on one from md up. Every state reserves that
// height, so nothing below the strip moves when the data arrives.
const SOURCE_SLOT = "mt-4 min-h-[39px] md:min-h-5";

/**
 * One cell. On phones a cell is about 152px wide at 360, too narrow for "1,234.56 USDT" at 32px, so
 * below sm the unit moves into the label ("In escrow now · USDT") and the value shows the number alone.
 * Every cell keeps the same foot slot, filled or not, so the cells line up.
 */
function Cell({ i, children, foot }: { i: number; children: ReactNode; foot?: ReactNode }) {
  const { label, usdt } = CELLS[i];
  return (
    <div className={cn("relative min-w-0 py-6 lg:col-span-3 lg:py-8", RULES[i])}>
      <dt className="t-micro text-faint">
        <span>
          {label}
          {usdt ? (
            <span className="sm:hidden">
              {" "}
              <span aria-hidden>·</span> USDT
            </span>
          ) : null}
        </span>
      </dt>
      {/* A fixed line box (1.1em of the number size), so skeleton, dash and figure are the same height. */}
      <dd className="t-num-lg mt-3 flex h-[1.1em] items-center text-ink">{children}</dd>
      <dd className={FOOT_SLOT}>{foot}</dd>
    </div>
  );
}

// The foot under each figure: the bar alone on phones, the bar and one line of words from sm up.
const FOOT_SLOT = "mt-3 h-1 sm:h-[26px]";

const wei = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/**
 * How the early releases ended: settled (yellow), still on a job that has not ended (hatched), written
 * off (a thin red). The three add up to everything released early, as /api/stats counts it.
 */
function ReleasedSplit({ s }: { s: Stats }) {
  const a = s.advances;
  const total = wei(a?.released);
  if (!a || total <= 0n) return <span className="sr-only">Nothing released early yet</span>;
  const parts = [
    { amount: a.releasedThenSettled, cls: "bg-accent", word: "settled" },
    { amount: a.outstanding, cls: "calc-held", word: "open" },
    { amount: a.principalWrittenOff, cls: "bg-danger/80", word: "written off" },
  ].filter((p) => wei(p.amount) > 0n);
  const said = parts.map((p) => `${p.amount.usdt} ${p.word}`).join(", ");
  return (
    <>
      <span className="sr-only">Of it: {said}.</span>
      <span aria-hidden className="flex h-1 w-full gap-0.5 overflow-hidden rounded-full">
        {parts.map((p) => (
          <span key={p.word} className={cn("h-full rounded-full", p.cls)} style={{ width: `${(Number((wei(p.amount) * 10000n) / total) / 100).toFixed(2)}%` }} />
        ))}
      </span>
      <span aria-hidden className="mt-2 hidden truncate text-[12px] leading-4 text-faint sm:block">
        {parts.map((p, i) => (
          <Fragment key={p.word}>
            {i ? " · " : null}
            <span className="tnum text-muted">{p.amount.usdt}</span> {p.word}
          </Fragment>
        ))}
      </span>
    </>
  );
}

/** The API gave nothing for this figure: a faint dash, never an invented zero. */
function Missing() {
  return (
    <>
      <span aria-hidden className="text-faint">
        —
      </span>
      <span className="sr-only">not available</span>
    </>
  );
}

/** A USDT figure: the unit beside it from sm up, in the label below sm. */
function Usdt({ a }: { a: Amount | null | undefined }) {
  if (!a?.usdt) return <Missing />;
  // One Money, so one set of rolling digits (two copies toggled by display made every digit roll on
  // first paint). The unit beside it uses Money's own unit style and shows from sm up. Screen readers
  // hear the value and unit once, from the sr-only text.
  return (
    <span className="whitespace-nowrap" title={`${a.exact} USDT`}>
      <span className="sr-only">{a.usdt} USDT</span>
      <span aria-hidden>
        <Money a={a} size="lg" unit={null} live />
        <span className="ml-[0.3em] hidden text-[0.6em] text-faint sm:inline">USDT</span>
      </span>
    </span>
  );
}

/** A count. Roll splits the digits into spans, so the full number is given to screen readers once. */
function Num({ n }: { n: number | null | undefined }) {
  if (typeof n !== "number") return <Missing />;
  return (
    <>
      <span className="sr-only">{n.toLocaleString("en-US")}</span>
      <span aria-hidden>
        <Count n={n} size="lg" live />
      </span>
    </>
  );
}

// The compact form of the design system's Waiting copy: one line under the strip, so the strip keeps
// its shape. The API's own message is on the line's title.
const WAIT: Record<Problem, string> = {
  not_deployed: "Waiting for the contracts to be deployed. These totals fill in from their events once they are.",
  index_unavailable: "Waiting for the event index. It stopped at blocks it could not verify and resumes by itself.",
  unreachable: "Waiting for the Floatline API. These totals are read from it and nothing is kept on this page.",
  not_found: "The API has no totals to give yet.",
  bad_request: "The API refused the totals request.",
  error: "The API answered with an error, so no totals are shown. Try again in a minute.",
};

function Source({ s }: { s: Stats }) {
  const now = useNow(1000);
  const network = networkName(useHealth()?.chainId);
  const sync = s.lastSyncAt;
  const at = typeof sync === "number" ? new Date(sync * 1000).toISOString() : sync;
  const updated = ago(at, now);
  const holders = s.holdersInteracted;
  const parts: ReactNode[] = [
    typeof s.indexedThrough === "number" ? (
      <>
        Read from the event index at block <span className="tnum">{s.indexedThrough.toLocaleString("en-US")}</span>
      </>
    ) : (
      "Read from the event index"
    ),
  ];
  if (updated) parts.push(`updated ${updated}`);
  if (s.indexError) parts.push("the last sync failed, so these may be behind");
  if (s.vault && !s.vault.acceptingJobs) parts.push("new jobs, asks and releases are paused");
  if (typeof holders === "number" && network) {
    parts.push(
      <>
        <span className="tnum">{holders.toLocaleString("en-US")}</span> Agent ID {holders === 1 ? "holder" : "holders"} on {network}
      </>,
    );
  }
  // Each part is kept whole; a line can only break after a separator, and the dot stays at the end of
  // the line it closes. Screen readers hear a comma where the eye sees the dot.
  return (
    <p className={cn("t-small text-faint", SOURCE_SLOT)}>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i ? " " : null}
          <span className="whitespace-nowrap">
            {p}
            {i < parts.length - 1 ? (
              <>
                <span className="sr-only">,</span>
                <span aria-hidden>{" ·"}</span>
              </>
            ) : null}
          </span>
        </Fragment>
      ))}
    </p>
  );
}

export function Totals() {
  const got = useApi<Stats>("/api/stats", 15000);
  const loading = !got || got.state === "loading";

  let body: ReactNode;
  if (loading) {
    body = (
      <>
        <span role="status" className="sr-only">
          Loading the totals
        </span>
        <dl className={STRIP}>
          {CELLS.map((_, i) => (
            <Cell key={i} i={i} foot={i === 1 ? <span aria-hidden className="skel block h-1 w-full rounded-full" /> : null}>
              <span aria-hidden className="skel block h-[0.72em] w-[3.4em] rounded-tag" />
            </Cell>
          ))}
        </dl>
        <div aria-hidden className={cn("flex flex-col justify-center gap-2", SOURCE_SLOT)}>
          <span className="skel block h-3 w-full max-w-[320px] rounded-tag md:w-64" />
          <span className="skel block h-3 w-40 rounded-tag md:hidden" />
        </div>
      </>
    );
  } else if (got.state === "problem") {
    body = (
      <>
        <dl className={STRIP}>
          {CELLS.map((_, i) => (
            <Cell key={i} i={i}>
              <Missing />
            </Cell>
          ))}
        </dl>
        <p role="status" title={got.message || undefined} className={cn("t-small text-faint", SOURCE_SLOT)}>
          {WAIT[got.problem]}
        </p>
      </>
    );
  } else {
    const s = got.data;
    const lost = s.advances?.principalWrittenOff;
    body = (
      <>
        <dl className={STRIP}>
          <Cell i={0}>
            <Usdt a={s.vault?.escrowed} />
          </Cell>
          <Cell i={1} foot={<ReleasedSplit s={s} />}>
            <Usdt a={s.advances?.released} />
          </Cell>
          <Cell i={2}>
            <Num n={s.jobs?.byStatus?.Accepted} />
          </Cell>
          <Cell i={3}>
            <Usdt a={lost} />
          </Cell>
        </dl>
        <Source s={s} />
      </>
    );
  }

  return (
    <section aria-labelledby="totals-title" aria-busy={loading || undefined} className="pb-0">
      <div className="wrap">
        <h2 id="totals-title" className="sr-only">
          Live totals
        </h2>
        {body}
      </div>
    </section>
  );
}
