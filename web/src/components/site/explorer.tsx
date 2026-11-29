"use client";

import { ArrowRight, Check, ChevronDown, FileText, Radio, ScrollText } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Dot, Micro, Money, Pct, Section, StatusChip, jobState, useHealth } from "@/components/ds";
import type { StatusTone } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import type { Job, JobDetail, JobsList, Meta, Problem } from "@/lib/api";
import { ago, networkName, short, useApi, useNow, when } from "@/lib/api";
import { cn } from "@/lib/utils";
import styles from "./explorer.module.css";
import { Totals } from "./totals";

/* ------------------------------------------------------------------ view model */

type Tone = StatusTone;
type Step = { label: string; done: boolean; tone?: Tone };
type Line = { n?: string; from: string; to: string; amount: string; pool?: boolean; note?: string; danger?: boolean };

type View = {
  id: string;
  href?: string;
  status: string;
  disputed?: boolean;
  price: string;
  operator: { name: string | null; address: string } | null;
  customer: { name: string | null; address: string } | null;
  steps: Step[];
  title: string;
  chip?: { tone: Tone; text: string };
  lines: Line[];
  split?: { pool: number; label: string };
  creditEarned?: boolean;
  creditChange?: JobDetail["creditChange"];
  foot?: string;
};

const num = (v: string | undefined) => Number(v ?? 0) || 0;

function steps(job: Job): Step[] {
  const adv = "principal" in job.advance;
  const s = job.status;
  const funded = s !== "Created" && s !== "Cancelled";
  const delivered = Boolean(job.deliveredAt) || s === "Accepted";
  const end: Step =
    s === "Accepted"
      ? { label: "Settled", done: true, tone: "good" }
      : s === "Refunded"
        ? { label: "Refunded", done: true, tone: "ended" }
        : s === "Cancelled"
          ? { label: "Cancelled", done: true, tone: "ended" }
          : { label: "Settled", done: false };
  const out: Step[] = [{ label: "Posted", done: true }, { label: "Funded", done: funded }];
  if (adv || !delivered) out.push({ label: "Advanced", done: adv });
  out.push({ label: "Delivered", done: delivered }, end);
  return out;
}

function fromJob(job: Job, detail: JobDetail | null): View {
  const adv = "principal" in job.advance ? job.advance : null;
  const price = job.price.usdt;
  const base = {
    id: short(job.jobId),
    href: `/job/?id=${job.jobId}`,
    status: job.status,
    disputed: job.disputed,
    price,
    operator: job.operator ? { name: job.operator.agentId, address: job.operator.address } : null,
    customer: job.customer ? { name: job.customer.agentId, address: job.customer.address } : null,
    steps: steps(job),
  };
  const rate = adv ? `at a ${Math.round(adv.rateBps / 100)}% rate` : "";

  if (job.status === "Accepted") {
    const settled = detail?.jobId === job.jobId ? detail : null;
    const transfers = settled?.receipt?.transfers;
    const lines: Line[] = transfers?.length
      ? transfers.map((t) => ({
          n: String(t.order).padStart(2, "0"),
          from: t.fromLabel || short(t.from),
          to: t.toLabel || short(t.to),
          amount: t.amount.usdt,
          pool: t.toLabel === "FloatPool",
          note: t.toLabel === "FloatPool" && adv ? `${adv.principal.usdt} advance + ${adv.fee.usdt} fee` : undefined,
        }))
      : [
          ...(job.settlement && num(job.settlement.poolRepaid.usdt) > 0
            ? [{ n: "01", from: "JobVault", to: "FloatPool", amount: job.settlement.poolRepaid.usdt, pool: true, note: "advance and fee" }]
            : []),
          ...(job.settlement
            ? [{ n: num(job.settlement.poolRepaid.usdt) > 0 ? "02" : "01", from: "JobVault", to: "Operator", amount: job.settlement.operatorNet.usdt }]
            : []),
        ];
    const pool = num(job.settlement?.poolRepaid.usdt);
    return {
      ...base,
      title: "Settlement, one transaction",
      chip: settled?.receipt?.poolPaidFirst ? { tone: "good", text: "Pool paid first" } : undefined,
      lines,
      split: pool > 0 ? { pool: pool / (num(price) || 1), label: "repaid to the pool" } : undefined,
      creditEarned: job.settlement?.creditEarned,
      creditChange: settled?.creditChange,
    };
  }

  if (job.status === "Refunded" || job.status === "Cancelled") {
    const lines: Line[] = [];
    if (job.status === "Refunded") lines.push({ n: "01", from: "JobVault", to: "Customer", amount: price, note: "the whole price" });
    if (adv && adv.status === "WrittenOff") lines.push({ from: "FloatPool", to: "written off", amount: adv.principal.usdt, danger: true, note: "the pool's loss" });
    return {
      ...base,
      title: job.status === "Refunded" ? "Refund, one transaction" : "Cancelled before funding",
      chip: adv?.status === "WrittenOff" ? { tone: "danger", text: "Advance written off" } : undefined,
      lines,
      foot: adv?.status === "WrittenOff" ? "The write-off stays on the operator's Agent ID for good." : undefined,
    };
  }

  const lines: Line[] = [];
  if (job.status !== "Created") lines.push({ from: "Customer", to: "JobVault", amount: price, note: "held in escrow" });
  if (adv) lines.push({ from: "FloatPool", to: "Operator", amount: adv.principal.usdt, pool: true, note: rate });
  return {
    ...base,
    title: adv ? "Advance out, repaid first at settlement" : job.status === "Created" ? "Waiting for the customer to fund" : "In escrow, no advance drawn",
    chip: adv ? { tone: "working", text: "Advance out" } : undefined,
    lines,
    split: adv ? { pool: num(adv.principal.usdt) / (num(price) || 1), label: "advanced by the pool" } : undefined,
  };
}

const ACTIVITY_STATE: Record<Problem | "empty", { label: string; title: string; body: string }> = {
  not_deployed: {
    label: "Prelaunch",
    title: "Awaiting contract deployment",
    body: "Jobs will appear here once the contracts are deployed and the first job is posted.",
  },
  index_unavailable: {
    label: "Index catching up",
    title: "Job activity is syncing",
    body: "The index is catching up with the chain. Verified jobs will appear when it finishes.",
  },
  unreachable: {
    label: "Feed offline",
    title: "Job activity is unavailable",
    body: "Floatline can’t reach its activity feed right now. This view checks for new data automatically.",
  },
  not_found: {
    label: "Feed unavailable",
    title: "Job activity is unavailable",
    body: "The activity feed did not return a job list. This view checks for new data automatically.",
  },
  bad_request: {
    label: "Feed unavailable",
    title: "Job activity is unavailable",
    body: "The activity feed did not return a job list. This view checks for new data automatically.",
  },
  error: {
    label: "Feed unavailable",
    title: "Job activity is unavailable",
    body: "The activity feed did not return a job list. This view checks for new data automatically.",
  },
  empty: {
    label: "No jobs",
    title: "No jobs on this network yet",
    body: "The first posted job will appear here with its status, price, and on-chain record.",
  },
};

/* ------------------------------------------------------------------ pieces */

function syncedIso(meta: Meta | null): string | null {
  const t = meta?.lastSyncAt;
  if (typeof t === "number") return new Date(t < 1e12 ? t * 1000 : t).toISOString();
  return t ?? null;
}

function age(iso: string, now: number): string {
  const rel = ago(iso, now);
  if (!rel || rel.endsWith(" ago")) return rel;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

const TONE_TEXT: Record<Tone, string> = { open: "text-muted", funded: "text-info", working: "text-info", delivered: "text-muted", good: "text-good", danger: "text-danger", ended: "text-faint" };

function Row({
  selected,
  onSelect,
  address,
  name,
  id,
  price,
  advance,
  writtenOff,
  status,
  disputed,
  time,
  timeTitle,
}: {
  selected: boolean;
  onSelect: (withMotion: boolean) => void;
  address: string | null;
  name: string | null;
  id: string;
  price: ReactNode;
  advance?: ReactNode;
  writtenOff?: boolean;
  status: string;
  disputed?: boolean;
  time: string;
  timeTitle?: string;
}) {
  const [state, tone] = jobState(status, disputed);
  const word = status === "Accepted" ? "Settled" : state;
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={(event) => onSelect(event.detail > 0)}
        className={styles.jobRow}
      >
        <Identicon address={address} size={28} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[14px] leading-5 text-ink">{name || short(address) || id}</span>
          <span className="flex items-center gap-1.5 text-[12px] leading-4 text-faint">
            <Dot tone={tone} />
            <span className={cn("whitespace-nowrap", TONE_TEXT[tone])}>{word}</span>
            {time ? <span className="truncate" title={timeTitle}>{time}</span> : null}
          </span>
        </span>
        <span className="flex flex-col items-end">
          <span className="text-[14px] leading-5">{price}</span>
          {advance ? (
            <span className="text-[12px] leading-4 whitespace-nowrap text-faint">
              {writtenOff ? <span className="text-danger">Written off</span> : "Advance"} <span className="tnum">{advance}</span>
            </span>
          ) : (
            <span className="t-mono text-[11px] leading-4 text-faint">{id}</span>
          )}
        </span>
      </button>
    </li>
  );
}

function SkeletonRow() {
  return (
    <li className="grid h-[60px] grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 sm:px-5">
      <span className="skel block size-7 rounded-tag" />
      <span className="flex flex-col gap-1.5">
        <span className="skel block h-3 w-28 rounded-tag" />
        <span className="skel block h-2.5 w-20 rounded-tag" />
      </span>
      <span className="skel block h-3 w-16 rounded-tag" />
    </li>
  );
}

function Who({ role, p }: { role: string; p: View["operator"] }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <Identicon address={p?.address} size={32} />
      <div className="min-w-0">
        <p className="t-micro text-faint">{role}</p>
        <p className={cn("truncate text-[14px] leading-5", p ? "text-ink" : "text-faint")}>{p ? p.name || short(p.address) : "Not set yet"}</p>
      </div>
    </div>
  );
}

function Track({ steps }: { steps: Step[] }) {
  return (
    <ol className="flex items-start">
      {steps.map((s, i) => {
        const current = !s.done && (i === 0 || steps[i - 1].done);
        return (
          <li key={s.label} className={cn("relative flex min-w-0 flex-1 flex-col gap-2", i === steps.length - 1 && "flex-none")}>
            {i < steps.length - 1 ? (
              <span aria-hidden className={cn("absolute left-5 right-0 top-[9px] h-px", steps[i + 1].done ? "bg-line-strong" : "bg-line")} />
            ) : null}
            <span
              aria-hidden
              className={cn(
                "relative grid size-[19px] place-items-center rounded-full",
                s.done
                  ? s.tone === "good"
                    ? "bg-good text-bg"
                    : "bg-raised-2 text-ink"
                  : current
                    ? "border border-ink/70 bg-surface"
                    : "border border-line-strong bg-surface",
              )}
            >
              {s.done ? <Check strokeWidth={2.5} className="size-3" /> : current ? <span className="size-1.5 rounded-full bg-ink" /> : null}
            </span>
            <span className={cn("pr-1 text-[11px] leading-4 whitespace-nowrap sm:pr-2 sm:text-[12px]", s.done || current ? "text-ink" : "text-faint")}>
              {s.label}
              <span className="sr-only">{s.done ? ", done" : current ? ", next" : ", not yet"}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Detail({ v }: { v: View }) {
  const settled = v.status === "Accepted";
  return (
    <div className="flex h-full min-w-0 flex-col p-4 sm:p-7">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Micro>
          Job <span className="text-muted">{v.id}</span>
        </Micro>
        {settled ? <Chip tone="good">Settled</Chip> : <StatusChip status={v.status} disputed={v.disputed} />}
      </div>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-2">
        <p className="flex flex-col items-start gap-1">
          <span className="t-small text-muted">Job price</span>
          <Money value={v.price} size="lg" />
        </p>
      </div>

      <div className="mt-5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
        <Who role="Customer" p={v.customer} />
        <span aria-hidden className="text-faint">
          →
        </span>
        <Who role="Operator" p={v.operator} />
      </div>

      <div className="mt-6 border-t border-line pt-5">
        <Track steps={v.steps} />
      </div>

      <div className="mt-5 rounded-ctl border border-line bg-bg/60">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
          <p className="text-[13px] leading-5 text-muted">{v.title}</p>
          {v.chip ? <Chip tone={v.chip.tone}>{v.chip.text}</Chip> : null}
        </div>
        {v.lines.map((l, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-line px-4 py-3">
            <div className="flex min-w-0 items-baseline gap-2.5">
              {l.n ? <span className="t-mono text-[12px] text-faint">{l.n}</span> : null}
              <p className="min-w-0 text-[14px] leading-5 text-ink">
                <span className="hidden sm:inline">{l.from} <span aria-hidden className="text-faint">→ </span></span>
                <span className={l.danger ? "text-danger" : undefined}>{l.to}</span>
                {l.note ? <span className="block text-[12px] leading-4 text-faint">{l.note}</span> : null}
              </p>
            </div>
            <Money value={l.amount} tone={l.pool ? "accent" : l.danger ? "danger" : "ink"} className="text-[14px]" />
          </div>
        ))}
        {v.split ? (
          <div className="border-t border-line px-4 py-3">
            <div className="flex h-1.5 overflow-hidden rounded-full bg-raised-2" aria-hidden>
              <span className="rounded-full bg-accent" style={{ width: `${Math.min(100, Math.max(0, v.split.pool * 100)).toFixed(1)}%` }} />
            </div>
            <p className="mt-2 text-[12px] leading-4 text-faint">
              <span className="tnum text-muted">{Math.round(v.split.pool * 100)}%</span> of the price {v.split.label}
            </p>
          </div>
        ) : null}
      </div>
      {typeof v.creditEarned === "boolean" ? (
        <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line pb-3">
          <span className="t-small text-muted">{v.creditChange ? "Agent ID advance rate" : "Agent ID credit"}</span>
          {v.creditChange ? (
            <span className="inline-flex items-baseline gap-2 text-[17px] font-medium">
              <Pct bps={v.creditChange.beforeBps} tone="muted" />
              <span className="t-small text-faint"><span aria-hidden>→</span><span className="sr-only">to</span></span>
              <Pct bps={v.creditChange.afterBps} />
            </span>
          ) : (
            <span className="t-small text-ink">{v.creditEarned ? "Repayment credited" : "No credit earned"}</span>
          )}
        </div>
      ) : null}

      <div className="mt-auto flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-3">
        {v.foot ? <p className="text-[12px] leading-5 text-faint">{v.foot}</p> : null}
        {v.href ? (
          <Button href={v.href} variant="link" arrow className="min-h-11 text-ink">
            {settled || v.status === "Refunded" ? "View receipt" : "Open job"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function Unavailable({ state }: { state: (typeof ACTIVITY_STATE)[keyof typeof ACTIVITY_STATE] }) {
  return (
    <div className={styles.unavailable} role="status">
      <div className={styles.ledgerArt} aria-hidden>
        <div className={styles.ledgerSheet}>
          <ScrollText strokeWidth={1.35} />
        </div>
      </div>
      <div className={styles.unavailableCopy}>
        <h3 className="t-h3 text-ink">{state.title}</h3>
        <p className="t-body mt-2 max-w-[31rem] text-muted">{state.body}</p>
      </div>
    </div>
  );
}

function Explorer() {
  const got = useApi<JobsList>("/api/jobs?limit=6", 15000);
  const health = useHealth();
  const now = useNow(1000);
  const data = got?.state === "ok" ? got.data : null;
  const jobs = data?.jobs ?? [];
  const loading = !got || got.state === "loading";
  const [picked, setPicked] = useState<{ id: string; withMotion: boolean } | null>(null);
  const job = jobs.find((item) => item.jobId === picked?.id) ?? jobs[0];
  const detail = useApi<JobDetail>(job?.status === "Accepted" ? `/api/jobs/${job.jobId}` : null);
  const selectedDetail = detail?.state === "ok" ? detail.data : null;
  const view = job ? fromJob(job, selectedDetail) : null;
  const [browsing, setBrowsing] = useState(false);
  const listId = useId();
  const detailPanel = useRef<HTMLDivElement>(null);
  function selectJob(id: string, withMotion: boolean) {
    setPicked({ id, withMotion });
    if (browsing) {
      setBrowsing(false);
      requestAnimationFrame(() => detailPanel.current?.focus());
    }
  }

  const lastSync = syncedIso(data);
  const synced = ago(lastSync, now);
  const lagging = Boolean(data?.indexError || health?.index?.indexError || (lastSync && now - Date.parse(lastSync) > 90_000));
  let problem: Problem | "empty" = lagging ? "index_unavailable" : "empty";
  if (got?.state === "problem") problem = got.problem;
  if (health && !health.contractsDeployed) problem = "not_deployed";
  const waiting = ACTIVITY_STATE[problem];
  const stateLabel = loading ? "Loading" : !view ? waiting.label : lagging ? "Index catching up" : synced ? `Indexed ${synced}` : "Indexed";
  const network = networkName(health?.chainId);

  return (
    <div className={cn("app-frame", styles.window)} aria-busy={loading || undefined}>
      <header className={styles.toolbar}>
        <div className="flex min-w-0 items-center gap-2">
          <FileText aria-hidden className="size-4 shrink-0 text-muted" strokeWidth={1.6} />
          <span className="text-[14px] font-medium text-ink">Recent jobs</span>
        </div>
        <div className={styles.source}>
          {network ? <span className="text-muted">{network}</span> : null}
          <span className={styles.sync}>
            <Dot tone={view && !lagging ? "good" : "open"} />
            {stateLabel}
          </span>
        </div>
      </header>

      {loading ? (
        <div className={styles.board}>
          <ul aria-hidden className={cn(styles.list, "divide-y divide-line")}>
            {[0, 1, 2].map((i) => <SkeletonRow key={i} />)}
          </ul>
          <div className="hidden min-w-0 flex-col justify-center gap-4 p-7 lg:flex" aria-hidden>
            <span className="skel block h-3 w-32 rounded-tag" />
            <span className="skel block h-9 w-44 rounded-tag" />
            <span className="skel block h-20 w-full rounded-ctl" />
          </div>
          <span className="sr-only" role="status">Loading recent jobs</span>
        </div>
      ) : view ? (
        <div className={styles.board}>
          <div className={styles.list}>
            <button
              type="button"
              aria-controls={listId}
              aria-expanded={browsing}
              onClick={() => setBrowsing(!browsing)}
              className={styles.browse}
            >
              Choose a job
              <ChevronDown aria-hidden className="size-4" />
            </button>
            <div id={listId} className={cn(!browsing && "max-lg:hidden")}>
              <ul aria-label="Recent jobs" className="divide-y divide-line">
                {jobs.map((item) => {
                  const advance = "principal" in item.advance ? item.advance : null;
                  return (
                    <Row
                      key={item.jobId}
                      selected={item.jobId === job?.jobId}
                      onSelect={(withMotion) => selectJob(item.jobId, withMotion)}
                      address={item.operator?.address ?? null}
                      name={item.operator?.agentId ?? null}
                      id={short(item.jobId)}
                      price={<Money a={item.price} />}
                      advance={advance ? <Money a={advance.principal} unit={null} tone="muted" /> : null}
                      writtenOff={advance?.status === "WrittenOff"}
                      status={item.status}
                      disputed={item.disputed}
                      time={age(item.createdAt, now)}
                      timeTitle={when(item.createdAt)}
                    />
                  );
                })}
              </ul>
            </div>
          </div>
          <div ref={detailPanel} tabIndex={-1} className={styles.inspector} role="region" aria-live="polite" aria-label="Selected job">
            <div key={job?.jobId} data-animate={picked?.withMotion && job?.jobId === picked.id ? "" : undefined}>
              <Detail v={view} />
            </div>
          </div>
        </div>
      ) : <Unavailable state={waiting} />}
    </div>
  );
}

export function Activity() {
  return (
    <Section id="activity" label="activity-title" className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <Micro className={styles.eyebrow}><Radio aria-hidden size={14} strokeWidth={1.65} /> From JobVault</Micro>
          <h2 id="activity-title" className="t-h2 text-ink">Job activity</h2>
        </div>
        <div className={styles.sectionAside}>
          <p className="t-body text-muted">Inspect a job’s progress, transfers and repayment.</p>
          <Button href="/jobs/" variant="secondary" className="min-h-11">
            Browse all jobs <ArrowRight aria-hidden size={15} strokeWidth={1.7} />
          </Button>
        </div>
      </header>
      <Explorer />
      <Totals />
    </Section>
  );
}
