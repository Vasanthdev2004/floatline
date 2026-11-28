"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { ActionButton, Button, Count, Dot, Gate, JobsTable, Money, Panel, jobState } from "@/components/ds";
import type { StatusTone } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import {
  ago,
  isAddress,
  isJobId,
  short,
  useApi,
  useNow,
  type Job,
  type JobStatus,
  type JobsList,
  type Loaded,
  type Problem,
  type Stats,
} from "@/lib/api";
import { cn } from "@/lib/utils";

// /jobs: a compact title row, the stat strip, one control row (state filter and lookup), an optional
// party chip, the shared jobs table and paging. Every filter lives in the address bar (?status=,
// ?party=, ?page=), so a filtered list can be linked, and Back undoes a lookup or a page change.

const LIMIT = 50;

type Tab = { id: string; label: string; onlyWhenPicked?: boolean };

// The segmented control, in the order a job moves. Created and In progress are reachable by link
// (?status=Created) and appear as a segment only while they are the filter.
const TABS: Tab[] = [
  { id: "", label: "All" },
  { id: "open", label: "Open" },
  { id: "Created", label: "Created", onlyWhenPicked: true },
  { id: "Funded", label: "Funded" },
  { id: "InProgress", label: "In progress", onlyWhenPicked: true },
  { id: "Delivered", label: "Delivered" },
  { id: "Accepted", label: "Accepted" },
  { id: "Refunded", label: "Refunded" },
  { id: "Cancelled", label: "Cancelled" },
];
const ALL_IDS = TABS.map((t) => t.id);
const OPEN_STATES: JobStatus[] = ["Created", "Funded", "InProgress", "Delivered"];
// The state as a word inside a sentence ("no refunded jobs").
const WORD: Record<string, string> = {
  open: "open",
  Created: "created",
  Funded: "funded",
  InProgress: "in-progress",
  Delivered: "delivered",
  Accepted: "accepted",
  Refunded: "refunded",
  Cancelled: "cancelled",
};

const BAD_LOOKUP = "Use a 0x wallet address or a 0x job ID";
const WHAT =
  "Every job in JobVault as one row, newest first: its state, the operator and customer with their Agent ID names, any advance from FloatPool, and the price in USDT.";

type Counts = { total: number; by: Partial<Record<JobStatus, number>> };

function countOf(c: Counts | undefined, id: string): number | null {
  if (!c) return null;
  if (id === "") return c.total;
  if (id === "open") return OPEN_STATES.reduce((n, s) => n + (c.by[s] || 0), 0);
  return c.by[id as JobStatus] || 0;
}

function tally(jobs: Job[]): Counts {
  const by: Counts["by"] = {};
  for (const j of jobs) by[j.status] = (by[j.status] || 0) + 1;
  return { total: jobs.length, by };
}

/** The Agent ID name of `address` as the jobs give it: a name, null (holds none), or undefined (not seen). */
function nameIn(jobs: Job[] | undefined, address: string): string | null | undefined {
  if (!jobs || !address) return undefined;
  const a = address.toLowerCase();
  for (const j of jobs) {
    for (const p of [j.operator, j.customer]) if (p && p.address.toLowerCase() === a) return p.agentId;
  }
  return undefined;
}

/**
 * The last known value for `key`: a refetch (a new tab, a new page) keeps the previous counts and
 * name on screen instead of blanking them for a moment. `undefined` means "not known yet"; the
 * value must keep its identity between renders (memoised object or a string).
 */
function useHeld<T>(key: string, value: T | undefined): T | undefined {
  const [held, setHeld] = useState<{ key: string; value: T } | null>(null);
  if (value !== undefined && (held === null || held.key !== key || held.value !== value)) setHeld({ key, value });
  if (value !== undefined) return value;
  return held && held.key === key ? held.value : undefined;
}

// ---------------------------------------------------------------- URL

type UrlState = { status: string; party: string; page: number; bad: string };

/** The filters as the address bar has them now. A party that is not a 0x address comes back as `bad`. */
function readUrl(): UrlState {
  const q = new URLSearchParams(window.location.search);
  const s = q.get("status") || "";
  const p = (q.get("party") || "").trim();
  const pg = Number.parseInt(q.get("page") || "1", 10);
  return {
    status: ALL_IDS.includes(s) ? s : "",
    party: isAddress(p) ? p : "",
    page: Number.isFinite(pg) && pg > 1 ? pg : 1,
    bad: p && !isAddress(p) ? p : "",
  };
}

// ---------------------------------------------------------------- stat strip

const LABELS = ["Open jobs", "Advance out now", "Accepted", "Written off"] as const;
// The dot of what each cell counts, in the same status language as the table.
const LABEL_DOT: (StatusTone | null)[] = ["working", null, "good", "danger"];

// Hairlines between the cells: 2 x 2 on phones; from 768px one row on the 12-column grid, each
// divider on the left edge of columns 4, 7 and 10.
const FRAME = "grid grid-cols-2 card rounded-card border border-line bg-surface md:grid-cols-12 md:gap-x-6";
const EDGE = ["", "border-l", "border-t md:border-t-0 md:border-l", "border-l border-t md:border-t-0"];

// The compact form of the design system's Waiting copy (as on the home totals): one line, so the
// strip keeps its place.
const WAIT: Record<Problem, string> = {
  not_deployed: "Waiting for the contracts to be deployed. These totals fill in from their events once they are.",
  index_unavailable: "Waiting for the event index to catch up. The totals come back once the blocks are verified.",
  unreachable: "Waiting for the Floatline API. These totals are read from it and nothing is kept on this page.",
  not_found: "The API has no totals to give yet.",
  bad_request: "The API refused the totals request.",
  error: "The API answered with an error, so no totals are shown. Try again in a minute.",
};

function Cell({ i, children }: { i: number; children: ReactNode }) {
  const dot = LABEL_DOT[i];
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5 border-line px-4 py-3.5 md:col-span-3 md:px-5", EDGE[i])}>
      <dt className="t-micro flex items-center gap-2 text-faint">
        {dot ? <Dot tone={dot} /> : null}
        {LABELS[i]}
      </dt>
      <dd className="t-num-md text-ink">{children}</dd>
    </div>
  );
}

/** "All jobs in JobVault · read at block 143 · updated 12s ago": what the strip covers and how fresh it is. */
function Scope({ s, party, className }: { s: Stats; party: boolean; className?: string }) {
  const now = useNow(1000);
  const sync = s.lastSyncAt;
  const updated = ago(typeof sync === "number" ? new Date(sync * 1000).toISOString() : sync, now);
  const parts: ReactNode[] = [party ? "All jobs in JobVault, not only this party" : "All jobs in JobVault"];
  if (typeof s.indexedThrough === "number") {
    parts.push(
      <>
        read at block <span className="tnum">{s.indexedThrough.toLocaleString("en-US")}</span>
      </>,
    );
  }
  if (updated) parts.push(`updated ${updated}`);
  if (s.indexError) parts.push("the last sync failed, so these may be behind");
  return (
    <p className={cn("t-small text-faint", className)}>
      {parts.map((p, i) => (
        <span key={i}>
          {i ? <span aria-hidden> · </span> : null}
          {p}
        </span>
      ))}
    </p>
  );
}

/** The four totals. `scope` adds the source line under the strip (the title row carries it otherwise). */
function StatStrip({ got, party, scope }: { got: Loaded<Stats> | null; party: boolean; scope: boolean }) {
  if (got?.state === "problem") {
    return (
      <div className="flex min-h-[78px] items-center card rounded-card border border-line bg-surface px-4 py-3.5 md:px-5">
        <p role="status" className="t-small flex items-start gap-2 text-faint">
          <Dot tone="open" className="mt-[7px]" />
          <span>{WAIT[got.problem]}</span>
        </p>
      </div>
    );
  }
  if (got?.state !== "ok") {
    return (
      <>
        <dl aria-busy="true" aria-label="Loading the totals from the Floatline API" className={FRAME}>
          {LABELS.map((l, i) => (
            <Cell key={l} i={i}>
              <span aria-hidden className="skel block h-[1.2em] w-[3.4em] rounded-tag" />
            </Cell>
          ))}
        </dl>
        {scope ? (
          <div aria-hidden className="mt-3 flex h-5 items-center">
            <span className="skel block h-3 w-64 max-w-full rounded-tag" />
          </div>
        ) : null}
      </>
    );
  }
  const s = got.data;
  return (
    <>
      <dl aria-label="Totals across all jobs in JobVault" className={FRAME}>
        <Cell i={0}>
          <Count n={countOf({ total: s.jobs.total, by: s.jobs.byStatus }, "open")} size="md" live />
        </Cell>
        <Cell i={1}>
          <Money a={s.pool.outstanding} size="md" tone="accent" live />
        </Cell>
        <Cell i={2}>
          <Count n={s.jobs.byStatus.Accepted || 0} size="md" live />
        </Cell>
        <Cell i={3}>
          <Money a={s.advances.principalWrittenOff} size="md" live />
        </Cell>
      </dl>
      {scope ? <Scope s={s} party={party} className="mt-3" /> : null}
    </>
  );
}

// ---------------------------------------------------------------- title row

/**
 * The compact head of the page, used when the route gives the shell no title: the name and the
 * number of jobs on the left, what the list covers and how fresh it is on the right. It sits under
 * the fixed 60px nav, so the table starts within the first screen.
 */
function Head({ got, party }: { got: Loaded<Stats> | null; party: boolean }) {
  const s = got?.state === "ok" ? got.data : null;
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 pb-6 pt-[92px] md:pb-7 md:pt-[108px]">
      <h1 className="t-h2 flex items-baseline gap-3 text-ink">
        Jobs
        {s ? (
          <span className="t-num-md tnum text-faint">
            <span className="sr-only">, </span>
            {s.jobs.total.toLocaleString("en-US")}
            <span className="sr-only"> in total</span>
          </span>
        ) : null}
      </h1>
      {s ? (
        <Scope s={s} party={party} className="md:pb-1.5 md:text-right" />
      ) : (
        <p className="t-small text-faint md:pb-1.5">Every job in JobVault, newest first.</p>
      )}
    </header>
  );
}

// ---------------------------------------------------------------- controls

function Num({ n }: { n: number | null }) {
  if (n === null) return null;
  return (
    <span className="t-small tnum text-faint">
      <span className="sr-only">, </span>
      {n}
      <span className="sr-only">{n === 1 ? " job" : " jobs"}</span>
    </span>
  );
}

/**
 * One segment. Phones and tablets: a 44px chip in a row that scrolls sideways. From 1024px: a 32px
 * segment inside the 40px framed group. Selected is the raised fill with the strong hairline; never
 * yellow.
 */
function Segment({ tab, n, pressed, onPick }: { tab: Tab; n: number | null; pressed: boolean; onPick: () => void }) {
  // A single state carries its dot from the status system; "All" and "Open" cover several, so none.
  const tone = tab.id && tab.id !== "open" ? jobState(tab.id)[1] : null;
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onPick}
      className={cn(
        "inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-ctl border px-3 transition-colors duration-150 lg:h-8 lg:rounded-tag",
        pressed ? "border-line-strong bg-raised text-ink" : "border-transparent text-muted hover:text-ink",
      )}
    >
      {tone ? <Dot tone={tone} /> : null}
      <span className="t-small whitespace-nowrap">{tab.label}</span>
      <Num n={n} />
    </button>
  );
}

// ---------------------------------------------------------------- loading, empty, paging

// The loading table copies the header band of JobsTable and gives its columns the widths the loaded
// table settles at, so nothing moves when the rows arrive. Rows are 64px plus the hairline, as loaded.
const HEAD = ["Job", "Operator", "Customer", "State", "Advance", "Price", "Created", ""];
const COL_W = ["13.2%", "16.8%", "16.8%", "12.4%", "17.6%", "10.6%", "8.9%", "3.7%"];
const BAR_W = ["w-[86px]", "w-[96px]", "w-[96px]", "w-[72px]", "w-[64px]", "w-[64px]", "w-[48px]", ""];
const FADE = [1, 0.82, 0.64, 0.46];
const TH = "t-micro h-9 px-4 font-medium text-faint first:pl-5 last:pr-5";
const TD = "px-4 py-3 align-middle first:pl-5 last:pr-5";

function Bar({ className, row }: { className?: string; row: number }) {
  return <span className={cn("skel block rounded-tag", className)} style={{ animationDelay: `${row * 120}ms` }} />;
}

function LoadingTable() {
  return (
    <div role="status" aria-busy="true" className="overflow-hidden card rounded-card border border-line">
      <span className="sr-only">Loading jobs from the Floatline API</span>
      <table aria-hidden className="hidden w-full table-fixed border-collapse text-left lg:table">
        <colgroup>
          {COL_W.map((w, i) => (
            <col key={i} style={{ width: w }} />
          ))}
        </colgroup>
        <thead className="bg-surface">
          <tr>
            {HEAD.map((h, i) => (
              <th key={i} scope="col" className={cn(TH, (i === 5 || i === 6) && "text-right")}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {FADE.map((o, r) => (
            <tr key={r} className="border-t border-line" style={{ opacity: o }}>
              {BAR_W.map((w, i) => (
                <td key={i} className={TD}>
                  {i === 1 || i === 2 ? (
                    <span className="flex h-10 items-center gap-2.5">
                      <Bar row={r} className="size-6 shrink-0" />
                      <span className="flex flex-col gap-2">
                        <Bar row={r} className={cn("h-3.5", w)} />
                        <Bar row={r} className="h-3 w-[72px]" />
                      </span>
                    </span>
                  ) : i === 7 ? null : (
                    <span className={cn("flex h-10 items-center", (i === 5 || i === 6) && "justify-end")}>
                      <Bar row={r} className={cn("h-3.5", w)} />
                    </span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {/* Phones and tablets: the cards JobsTable draws there. */}
      <ul aria-hidden className="divide-y divide-line lg:hidden">
        {FADE.map((o, r) => (
          <li key={r} className="px-4 py-4 sm:px-5" style={{ opacity: o }}>
            <span className="flex h-6 items-center justify-between">
              <Bar row={r} className="h-3.5 w-20" />
              <Bar row={r} className="h-3.5 w-16" />
            </span>
            <span className="mt-2.5 flex h-6 items-center gap-2">
              <Bar row={r} className="size-6 shrink-0" />
              <Bar row={r} className="h-3.5 w-24" />
              <Bar row={r} className="ml-3 size-6 shrink-0" />
              <Bar row={r} className="h-3.5 w-24" />
            </span>
            <span className="mt-2 flex h-5 items-center justify-between">
              <Bar row={r} className="h-3 w-28" />
              <Bar row={r} className="h-3 w-24" />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Quiet({ title, body, action }: { title: string; body: ReactNode; action?: ReactNode }) {
  return (
    <Panel className="p-6 md:p-8">
      <div role="status">
        <h3 className="t-h3 text-ink">{title}</h3>
        <p className="t-body mt-2 max-w-[620px] text-muted">{body}</p>
        {action ? <div className="mt-4">{action}</div> : null}
      </div>
    </Panel>
  );
}

/** "Showing 51–100 of 140" with Previous and Next, only when the filter has more than one page. */
function Pager({ total, offset, shown, onPage }: { total: number; offset: number; shown: number; onPage: (page: number) => void }) {
  if (total <= LIMIT) return null;
  const page = Math.floor(offset / LIMIT) + 1;
  const from = shown ? offset + 1 : 0;
  const to = offset + shown;
  return (
    <div className="mt-4 flex flex-col items-stretch gap-3 md:flex-row md:items-center md:justify-between">
      <p className="t-small tnum text-faint" role="status">
        Showing {from.toLocaleString("en-US")}–{to.toLocaleString("en-US")} of {total.toLocaleString("en-US")}
      </p>
      <nav aria-label="Pages of jobs" className="grid grid-cols-2 gap-2 md:flex">
        <ActionButton size="sm" className="h-11 md:h-8" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </ActionButton>
        <ActionButton size="sm" className="h-11 md:h-8" disabled={to >= total} onClick={() => onPage(page + 1)}>
          Next
        </ActionButton>
      </nav>
    </div>
  );
}

// ---------------------------------------------------------------- the view

/**
 * `head` draws the compact title row of the page. Use it when the route gives PageShell no title;
 * without it the view starts at the stat strip, under whatever header the shell draws.
 */
export function JobsView({ head = false }: { head?: boolean }) {
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("");
  const [party, setParty] = useState("");
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const top = useRef<HTMLDivElement>(null);
  const seg = useRef<HTMLDivElement>(null);
  const router = useRouter();

  // The filters live in the address bar: read them after hydration and again on Back / Forward.
  useEffect(() => {
    const sync = () => {
      const u = readUrl();
      setStatus(u.status);
      setParty(u.party);
      setPage(u.page);
      setTyped(u.bad);
      setError(u.bad ? BAD_LOOKUP : "");
      setReady(true);
    };
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  /** Set the filters and write them to the address bar. A state tab replaces the entry; a lookup, a cleared filter or a page is a new one, so Back undoes it. */
  const apply = (s: string, p: string, pg = 1, push = true) => {
    setStatus(s);
    setParty(p);
    setPage(pg);
    const q = new URLSearchParams();
    if (s) q.set("status", s);
    if (p) q.set("party", p);
    if (pg > 1) q.set("page", String(pg));
    const qs = q.toString();
    const url = qs ? `?${qs}` : window.location.pathname;
    if (push) window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
  };

  const q = new URLSearchParams({ limit: String(LIMIT) });
  if (page > 1) q.set("offset", String((page - 1) * LIMIT));
  if (status) q.set("status", status);
  if (party) q.set("party", party);
  const got = useApi<JobsList>(ready ? `/api/jobs?${q.toString()}` : null);
  const statsGot = useApi<Stats>("/api/stats", 15000);

  // With a party filter the segment counts and the party's name come from that party's own jobs. When
  // the unfiltered first page already holds all of them, that list is enough; otherwise one 200-row
  // read of the party (the API's ceiling) gives the counts.
  const list = got?.state === "ok" ? got.data : null;
  const covers = !!party && !status && !!list && list.offset === 0 && list.total <= list.jobs.length;
  const partyGot = useApi<JobsList>(ready && party && (status || (list && !covers)) ? `/api/jobs?party=${party}&limit=200` : null);
  const partyList = partyGot?.state === "ok" ? partyGot.data : null;
  const stats = statsGot?.state === "ok" ? statsGot.data : null;

  const source = party ? (covers ? list : partyList) : null;
  const freshCounts = useMemo<Counts | undefined>(() => {
    if (party) return source && source.total <= source.jobs.length ? tally(source.jobs) : undefined;
    return stats ? { total: stats.jobs.total, by: stats.jobs.byStatus } : undefined;
  }, [party, source, stats]);
  const counts = useHeld(party, freshCounts);
  const seen = nameIn(partyList?.jobs, party);
  const name = useHeld(party, seen !== undefined ? seen : nameIn(list?.jobs, party));

  // On phones the state row scrolls sideways: keep the selected segment in view (a linked
  // ?status=Cancelled would otherwise start off screen). Runs again once the counts arrive, since
  // they widen every segment.
  const countsKnown = counts !== undefined;
  useEffect(() => {
    const g = seg.current;
    const b = g?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!g || !b || g.scrollWidth <= g.clientWidth) return;
    const left = b.offsetLeft - 16;
    const right = b.offsetLeft + b.offsetWidth + 16;
    if (left < g.scrollLeft) g.scrollLeft = left;
    else if (right > g.scrollLeft + g.clientWidth) g.scrollLeft = right - g.clientWidth;
  }, [status, ready, countsKnown]);

  const lookup = () => {
    const v = typed.trim();
    if (!v) {
      setError("");
    } else if (isJobId(v)) {
      setError("");
      router.push(`/job/?id=${v}`);
    } else if (isAddress(v)) {
      setError("");
      setTyped("");
      apply(status, v);
    } else {
      setError(BAD_LOOKUP);
    }
  };

  const toPage = (pg: number) => {
    apply(status, party, pg);
    top.current?.scrollIntoView({ block: "start" });
  };

  const who = name || (party ? short(party) : "");
  const emptyBody = `JobVault has no ${WORD[status] ? `${WORD[status]} ` : ""}jobs${party ? ` with ${who} as operator or customer` : ""}.`;
  const tabs = TABS.filter((t) => !t.onlyWhenPicked || t.id === status);

  return (
    <div>
      {head ? <Head got={statsGot} party={!!party} /> : null}
      <StatStrip got={statsGot} party={!!party} scope={!head} />

      <div ref={top} className="mt-6 grid scroll-mt-24 gap-3 md:mt-8 xl:flex xl:items-start">
        <div className="min-w-0 xl:shrink-0">
          <div
            ref={seg}
            role="group"
            aria-label="Filter by state"
            className={cn(
              "relative -mx-4 flex snap-x gap-1 overflow-x-auto scroll-px-4 px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              "lg:mx-0 lg:inline-flex lg:h-10 lg:snap-none lg:items-center lg:overflow-visible lg:rounded-ctl lg:border lg:border-line lg:p-1",
            )}
          >
            {tabs.map((t) => (
              <Segment key={t.id || "all"} tab={t} n={countOf(counts, t.id)} pressed={status === t.id} onPick={() => apply(t.id, party, 1, false)} />
            ))}
          </div>
        </div>

        <form
          role="search"
          aria-label="Look up a wallet address or job ID"
          noValidate
          className="min-w-0 xl:flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            lookup();
          }}
        >
          <div className="flex gap-2">
            <label htmlFor="jobs-lookup" className="sr-only">
              Wallet address or job ID
            </label>
            <input
              id="jobs-lookup"
              name="lookup"
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="0x address or job ID"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                if (error) setError("");
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "jobs-lookup-error" : undefined}
              className={cn(
                "t-mono h-11 min-w-0 flex-1 rounded-ctl border bg-surface px-3 text-ink transition-colors duration-150 placeholder:text-faint md:h-10",
                error ? "border-danger" : "border-line hover:border-line-strong focus:border-line-strong",
              )}
            />
            <ActionButton type="submit" variant="secondary" className="h-11 md:h-10">
              Look up
            </ActionButton>
          </div>
          {error ? (
            <p id="jobs-lookup-error" className="t-small mt-2 text-danger">
              {error}
            </p>
          ) : null}
        </form>
      </div>

      {party ? (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1">
          <button
            type="button"
            onClick={() => apply(status, "")}
            aria-label={`Remove the party filter ${name ? `${name}, ` : ""}${party}`}
            className="group inline-flex h-11 max-w-full items-center gap-2 rounded-ctl border border-line-strong bg-raised pl-3 pr-2 transition-colors duration-150 hover:bg-raised-2 md:h-8"
          >
            <span className="t-micro text-faint">Party</span>
            <Identicon address={party} size={20} />
            {name ? <span className="t-small truncate text-ink">{name}</span> : null}
            <span className={cn("t-mono", name ? "text-muted" : "text-ink")}>{short(party)}</span>
            <X aria-hidden strokeWidth={1.75} className="size-3.5 shrink-0 text-faint transition-colors duration-150 group-hover:text-ink" />
          </button>
          {name === null ? <span className="t-small text-faint">No Agent ID name</span> : null}
          <Button variant="link" href={`/credit/?address=${party}`} className="h-11 md:h-8">
            View credit
          </Button>
        </div>
      ) : null}

      <div className="mt-4">
        <h2 className="sr-only">{status || party ? "Filtered jobs" : "All jobs"}</h2>
        <Gate got={got} what={WHAT} loading={<LoadingTable />}>
          {(data) =>
            data.jobs.length ? (
              <>
                <JobsTable jobs={data.jobs} label="Jobs, newest first. Each row opens the job." />
                <Pager total={data.total} offset={data.offset} shown={data.jobs.length} onPage={toPage} />
              </>
            ) : data.total > 0 ? (
              <Quiet
                title="This page is past the last job"
                body={`This filter has ${data.total === 1 ? "1 job" : `${data.total} jobs`}, and they end before page ${Math.floor(data.offset / LIMIT) + 1}.`}
                action={
                  <ActionButton variant="link" onClick={() => toPage(1)}>
                    Go to the first page
                  </ActionButton>
                }
              />
            ) : status || party ? (
              <Quiet
                title="No jobs match this filter"
                body={emptyBody}
                action={
                  <ActionButton variant="link" onClick={() => apply("", "")}>
                    Clear filters
                  </ActionButton>
                }
              />
            ) : (
              <Quiet title="No jobs yet" body="JobVault holds no jobs yet. The first one appears here once its transaction is indexed." />
            )
          }
        </Gate>
      </div>
    </div>
  );
}
