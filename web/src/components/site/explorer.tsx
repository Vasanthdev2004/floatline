"use client";

import { Check, ChevronDown, RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Chip, Micro, Money, NetworkChip, Pct, StatusChip, jobState } from "@/components/ds";
import type { StatusTone } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import type { FeaturedSettlement, Job, JobDetail, JobsList, Loaded, Meta, Problem } from "@/lib/api";
import { ago, short, useApi, useNow, when } from "@/lib/api";
import { cn, jobPriceMorph } from "@/lib/utils";

// The product, in the hero: a small live explorer. The list on the left is the newest jobs read from
// the API; choosing one shows, on the right, where it stands and how its money moved, with the pool's
// share in yellow. Nothing in it is a screenshot. When the API has nothing to give, the same window
// shows rows that are labelled as an example, never as live data.
//
// Three things move, all on real data:
//   - the receipt plays its money in order when a job is shown (and again on Replay): each transfer
//     rises in, a light runs along it from payer to payee, then the split bar grows;
//   - two outcome keys put the two endings side by side: a settlement that repaid the pool first and a
//     refund where the pool wrote its advance off, both real jobs from the index;
//   - the list is polled, and a job that appears slides in at the top while the rest move down; a
//     job whose state changes swaps its word in place.

/* ------------------------------------------------------------------ view model */

type Tone = StatusTone;
type Step = { label: string; done: boolean; tone?: Tone };
type Line = { n?: string; from: string; to: string; amount: string; pool?: boolean; note?: string; danger?: boolean };

type View = {
  id: string;
  jobId?: string;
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
    jobId: job.jobId,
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
          note: t.toLabel === "FloatPool" ? "advance and fee" : undefined,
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

/* ------------------------------------------------------------------ example (no live data) */

const EXAMPLE_WHY: Record<Problem | "empty", string> = {
  not_deployed: "Contracts not deployed yet",
  index_unavailable: "Index unavailable",
  unreachable: "API not reachable",
  not_found: "No jobs yet",
  bad_request: "API refused the request",
  error: "API error",
  empty: "No jobs yet",
};

// Shown only when there is no live data, under the label "Example · not on chain". Each row is a new
// Agent ID, so its advance is the smallest of 50% of the price, the 1.80 USDT starting limit and the
// 2.00 USDT cap per advance in the pilot. The fee is 2% of the advance.
type ExampleRow = { key: string; status: string; name: string; address: string; price: string; advance?: string; time: string; view: View };
function example(i: number, status: string, price: string, advance: string | undefined, time: string): ExampleRow {
  const name = `operator-${"abcde"[i]}.ai`;
  const address = `0x${String(i + 1).repeat(40)}`;
  const customer = { name: "customer.ai", address: `0x${"c".repeat(40)}` };
  const job = {
    jobId: `0x${String(i + 1).repeat(64)}`,
    status,
    disputed: false,
    price: { usdt: price },
    deliveredAt: status === "Delivered" || status === "Accepted" ? "x" : null,
    operator: { agentId: name, address },
    customer: { agentId: customer.name, address: customer.address },
    advance: advance ? { status: status === "Accepted" ? "Repaid" : "Issued", principal: { usdt: advance }, fee: { usdt: "0.00" }, rateBps: 5000 } : { status: "None" },
    settlement:
      status === "Accepted" && advance
        ? {
            poolRepaid: { usdt: (Number(advance) * 1.02).toFixed(2) },
            operatorNet: { usdt: (Number(price) - Number(advance) * 1.02).toFixed(2) },
            creditEarned: true,
          }
        : null,
  } as unknown as Job;
  const view = { ...fromJob(job, null), id: `0x0000…000${5 - i}`, jobId: undefined, href: undefined };
  if (view.creditEarned) view.creditChange = { beforeBps: 5000, afterBps: 5500 };
  return { key: address, status, name, address, price, advance, time, view };
}
const EXAMPLE: ExampleRow[] = [
  example(0, "Accepted", "3.00", "1.50", "3m ago"),
  example(1, "Funded", "2.00", "1.00", "11m ago"),
  example(2, "Delivered", "2.50", "1.25", "26m ago"),
  example(3, "InProgress", "5.00", "1.80", "48m ago"),
  example(4, "Created", "2.00", undefined, "1h ago"),
];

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

const EASE = [0.16, 1, 0.3, 1] as const;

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
  dim,
}: {
  selected: boolean;
  onSelect: () => void;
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
  dim?: boolean;
}) {
  const [word, tone] = jobState(status, disputed);
  return (
    <motion.li
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 60 }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.5, ease: EASE }}
      className="overflow-hidden"
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          "relative grid h-[60px] w-full grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 text-left transition-colors duration-150 focus-visible:-outline-offset-2 sm:px-5",
          selected ? "bg-raised" : "hover:bg-ink/[0.03]",
          dim && "opacity-70",
        )}
      >
        {selected ? <span aria-hidden className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent" /> : null}
        <Identicon address={address} size={28} />
        <span className="flex min-w-0 flex-col">
          <span className={cn("truncate text-[14px] leading-5", name ? "text-ink" : "text-faint")}>{name || "No Agent ID name"}</span>
          <span className="flex items-center gap-1.5 text-[12px] leading-4 text-faint">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={word}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.35, ease: EASE }}
                className={cn("whitespace-nowrap", TONE_TEXT[tone])}
              >
                {word}
              </motion.span>
            </AnimatePresence>
            <span aria-hidden>·</span>
            <span className="truncate" title={timeTitle}>
              {time}
            </span>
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
    </motion.li>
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
        <p className={cn("truncate text-[14px] leading-5", p?.name ? "text-ink" : "text-faint")}>{p ? p.name || "No Agent ID name" : "Not set yet"}</p>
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

// The order the receipt plays in: rows a beat apart, then the bar, then the credit line.
const ROW_BEAT = 160;
const flowDelay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

function Detail({ v, live, outcomes, onReplay }: { v: View; live: boolean; outcomes?: ReactNode; onReplay?: () => void }) {
  const settled = v.status === "Accepted";
  const after = 150 + v.lines.length * ROW_BEAT;
  return (
    <div className="flex h-full min-w-0 flex-col p-4 sm:p-7">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {outcomes ?? (
          <Micro>
            Job <span className="text-muted">{v.id}</span>
          </Micro>
        )}
        <span className="flex items-center gap-3">
          {outcomes ? <Micro className="max-sm:hidden">{v.id}</Micro> : null}
          <StatusChip status={v.status} disputed={v.disputed} />
        </span>
      </div>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-2">
        <p className="flex flex-col items-start gap-1">
          {settled ? <span className="t-small text-muted lg:hidden">Job price</span> : null}
          <span className="inline-block" style={v.jobId ? jobPriceMorph(v.jobId) : undefined}>
            <Money value={v.price} size="lg" />
          </span>
        </p>
        {settled && v.operator ? (
          <div className="min-w-0 lg:hidden">
            <Who role="Operator" p={v.operator} />
          </div>
        ) : null}
      </div>

      <div className={cn("mt-5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3", settled && "max-lg:hidden")}>
        <Who role="Customer" p={v.customer} />
        <span aria-hidden className="text-faint">
          →
        </span>
        <Who role="Operator" p={v.operator} />
      </div>

      <div className={cn("mt-6 border-t border-line pt-5", settled && "max-lg:hidden")}>
        <Track steps={v.steps} />
      </div>

      <div className="mt-4 flex-1 rounded-ctl border border-line bg-bg/60 lg:mt-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
          <p className="text-[13px] leading-5 text-muted">{v.title}</p>
          <span className="flex items-center gap-2">
            {v.chip ? <Chip tone={v.chip.tone}>{v.chip.text}</Chip> : null}
            {onReplay && v.lines.length ? (
              <button
                type="button"
                onClick={onReplay}
                aria-label="Play the money movement again"
                title="Replay"
                className="btn-icon relative grid size-7 place-items-center rounded-ctl text-faint motion-reduce:hidden"
              >
                <RotateCcw aria-hidden strokeWidth={1.75} className="size-3.5" />
              </button>
            ) : null}
          </span>
        </div>
        {v.lines.map((l, i) => (
          <div
            key={i}
            data-flow={l.pool ? "pool" : l.danger ? "loss" : undefined}
            style={{ "--i": i } as CSSProperties}
            className="flow-row grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-line px-4 py-3"
          >
            <div className="flex min-w-0 items-baseline gap-3">
              {l.n ? <span className="t-mono text-[12px] text-faint">{l.n}</span> : null}
              <p className="min-w-0 text-[14px] leading-5 text-ink">
                <span className={cn(settled && "max-lg:hidden")}>{l.from} <span className="text-faint">→ </span></span>
                <span className={l.danger ? "text-danger" : undefined}>{l.to}</span>
                {l.note ? <span className="ml-2 text-[12px] text-faint max-sm:hidden">{l.note}</span> : null}
              </p>
            </div>
            <Money value={l.amount} tone={l.pool ? "accent" : l.danger ? "danger" : "ink"} className="text-[14px]" />
          </div>
        ))}
        {v.split ? (
          <div className={cn("flow-late border-t border-line px-4 py-3", settled && "max-lg:hidden")} style={flowDelay(after)}>
            <div className="flex h-1.5 overflow-hidden rounded-full bg-raised-2" aria-hidden>
              <span
                className="flow-bar rounded-full bg-accent"
                style={{ width: `${Math.min(100, Math.max(0, v.split.pool * 100)).toFixed(1)}%`, ...flowDelay(after + 120) }}
              />
            </div>
            <p className="mt-2 text-[12px] leading-4 text-faint">
              <span className="tnum text-muted">{Math.round(v.split.pool * 100)}%</span> of the price {v.split.label}
            </p>
          </div>
        ) : null}
      </div>
      {typeof v.creditEarned === "boolean" ? (
        <div className="flow-late mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line pb-3" style={flowDelay(after + 420)}>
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

      <div className="mt-2 flex min-h-5 flex-wrap items-center justify-between gap-x-3 gap-y-1 lg:mt-4">
        <p className="text-[12px] leading-5 text-faint">{v.foot || (live ? "From contract events" : "Illustrative job")}</p>
        {v.href ? (
          <a href={v.href} className="t-small inline-flex min-h-11 items-center gap-1.5 text-ink transition-colors duration-150 hover:underline lg:min-h-5">
            {settled ? "View receipt" : "Open the job"} <span aria-hidden>→</span>
          </a>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the window */

/** The two endings, as keys over the receipt: the featured settlement and a refund with a write-off. */
function Outcomes({ on, onPick }: { on: "settled" | "loss" | null; onPick: (o: "settled" | "loss") => void }) {
  const key = (o: "settled" | "loss", label: string) => (
    <button
      type="button"
      aria-pressed={on === o}
      onClick={() => onPick(o)}
      className={cn(
        "relative h-7 rounded-tag px-2.5 text-[12px] font-medium transition-colors duration-150 after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']",
        on === o ? "bg-raised-2 text-ink shadow-[inset_0_1px_0_rgb(var(--fx)/0.08)]" : "text-muted hover:text-ink",
      )}
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Show one of the two endings" className="inline-flex h-8 items-center gap-0.5 rounded-ctl border border-line p-0.5">
      {key("settled", "Settled")}
      {key("loss", "Written off")}
    </div>
  );
}

export function Explorer({ featured }: { featured: Loaded<FeaturedSettlement> | null }) {
  const got = useApi<JobsList>("/api/jobs?limit=8", 8000);
  const refunds = useApi<JobsList>("/api/jobs?status=Refunded&limit=20", 30000);
  const now = useNow(1000);
  const data = got?.state === "ok" ? got.data : null;
  const newest = data?.jobs ?? [];
  const featuredJob = featured?.state === "ok" ? featured.data.job : null;
  // the newest refund whose advance the pool wrote off: the other ending
  const lossJob = refunds?.state === "ok" ? (refunds.data.jobs.find((j) => "principal" in j.advance && j.advance.status === "WrittenOff") ?? null) : null;
  const loading = !featuredJob && (!got || got.state === "loading" || !featured || featured.state === "loading");
  const [picked, setPicked] = useState<string | null>(null);
  const [replays, setReplays] = useState(0);
  const jobs = featuredJob && !newest.some((j) => j.jobId === featuredJob.jobId)
    ? [...newest.slice(0, 7), featuredJob]
    : newest;
  const fallback = newest.find((j) => j.settlement?.creditEarned) || newest.find((j) => j.status === "Accepted") || newest[0];
  const job = jobs.find((j) => j.jobId === picked) || (lossJob && lossJob.jobId === picked ? lossJob : null) || featuredJob || fallback;
  const outcome = !job ? null : job.jobId === featuredJob?.jobId ? "settled" : job.jobId === lossJob?.jobId ? "loss" : null;
  const needDetail = job?.status === "Accepted" && job.jobId !== featuredJob?.jobId;
  const detail = useApi<JobDetail>(needDetail ? `/api/jobs/${job.jobId}` : null);
  const fetchedDetail = detail?.state === "ok" ? detail.data : null;
  const selectedDetail = job?.jobId === featuredJob?.jobId ? featuredJob : fetchedDetail;
  const isExample = !loading && jobs.length === 0;
  const why = got?.state === "problem" ? EXAMPLE_WHY[got.problem] : EXAMPLE_WHY.empty;
  const [exPick, setExPick] = useState(EXAMPLE[0].key);
  const [browsing, setBrowsing] = useState(false);
  const detailPanel = useRef<HTMLDivElement>(null);
  function selectJob(id: string) {
    if (isExample) setExPick(id);
    else setPicked(id);
    if (browsing) {
      setBrowsing(false);
      detailPanel.current?.focus();
    }
  }
  const view = isExample ? (EXAMPLE.find((e) => e.key === exPick) || EXAMPLE[0]).view : job ? fromJob(job, selectedDetail) : null;

  const synced = ago(syncedIso(data), now);
  let right: ReactNode = null;
  if (loading) right = <span className="t-small text-faint">Loading</span>;
  else if (isExample) right = <span className="t-small text-faint">{why}</span>;
  else if (synced) right = <span className="t-small whitespace-nowrap text-faint">Synced {synced}</span>;

  return (
    <div className="overflow-hidden card rounded-card border border-line-strong bg-surface shadow-[var(--shadow-window)]">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-4 py-2 sm:px-5">
        <div className="flex min-h-6 min-w-0 items-center gap-3">
          <Micro as="h2" className={isExample ? "text-muted" : undefined}>
            <span id="hero-jobs">{isExample ? "Example · not on chain" : (
              <><span className="lg:hidden">{view?.status === "Accepted" ? "Settled job" : "Job details"}</span><span className="hidden lg:inline">Live jobs</span></>
            )}</span>
          </Micro>
          {isExample ? null : <NetworkChip />}
        </div>
        <span className={isExample ? "t-small text-faint" : "hidden lg:inline"}>{right}</span>
      </div>

      <div className="grid lg:grid-cols-[minmax(0,372px)_minmax(0,1fr)]">
        {/* The floor is the height of the featured settlement, so the window does not grow when the
            loading placeholder gives way to it and the text under the hero stays put. */}
        <div
          ref={detailPanel}
          tabIndex={-1}
          className="min-h-[436px] min-w-0 focus-visible:-outline-offset-2 lg:col-start-2 lg:row-start-1 lg:min-h-[604px]"
          aria-live="polite"
        >
          {view && !loading ? (
            <Detail
              key={`${view.id}:${replays}`}
              v={view}
              live={!isExample}
              onReplay={() => setReplays((n) => n + 1)}
              outcomes={
                !isExample && featuredJob && lossJob ? (
                  <Outcomes on={outcome} onPick={(o) => selectJob(o === "settled" ? featuredJob.jobId : lossJob.jobId)} />
                ) : undefined
              }
            />
          ) : (
            <div className="flex h-full flex-col gap-4 p-7" aria-busy="true" aria-label="Loading the job">
              <span className="skel block h-3 w-32 rounded-tag" />
              <span className="skel block h-9 w-44 rounded-tag" />
              <span className="skel block h-10 w-full rounded-tag" />
              <span className="skel block h-40 w-full rounded-ctl" />
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-col border-line max-lg:border-t lg:col-start-1 lg:row-start-1 lg:border-r">
          <button
            type="button"
            aria-controls="hero-job-list"
            aria-expanded={browsing}
            onClick={() => setBrowsing(!browsing)}
            className="t-small flex min-h-12 items-center justify-between px-4 text-ink hover:bg-raised focus-visible:-outline-offset-2 lg:hidden"
          >
            {isExample ? "Browse example jobs" : "Browse recent jobs"}
            <ChevronDown aria-hidden className={cn("size-4 text-faint", browsing && "rotate-180")} />
          </button>
          <div id="hero-job-list" className={cn("flex flex-1 flex-col", !browsing && "max-lg:hidden")}>
            {loading ? (
              <ul aria-busy="true" aria-label="Loading the newest jobs from the Floatline API" className="divide-y divide-line">
                {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                  <SkeletonRow key={i} />
                ))}
              </ul>
            ) : isExample ? (
              <ul aria-labelledby="hero-jobs" className="divide-y divide-line">
                <AnimatePresence initial={false}>
                  {EXAMPLE.map((r) => (
                    <Row
                      key={r.key}
                      selected={r.key === exPick}
                      onSelect={() => selectJob(r.key)}
                      address={r.address}
                      name={r.name}
                      id={r.view.id}
                      price={<Money value={r.price} />}
                      advance={r.advance ? <Money value={r.advance} unit={null} tone="muted" /> : null}
                      status={r.status}
                      time={r.time}
                      dim
                    />
                  ))}
                </AnimatePresence>
              </ul>
            ) : (
              <ul aria-label="Recent jobs" className="divide-y divide-line">
                <AnimatePresence initial={false}>
                  {jobs.map((j) => {
                    const adv = "principal" in j.advance ? j.advance : null;
                    return (
                      <Row
                        key={j.jobId}
                        selected={j.jobId === job?.jobId}
                        onSelect={() => selectJob(j.jobId)}
                        address={j.operator?.address ?? null}
                        name={j.operator?.agentId ?? null}
                        id={short(j.jobId)}
                        price={<Money a={j.price} />}
                        advance={adv ? <Money a={adv.principal} unit={null} tone="muted" /> : null}
                        writtenOff={adv?.status === "WrittenOff"}
                        status={j.status}
                        disputed={j.disputed}
                        time={age(j.createdAt, now)}
                        timeTitle={when(j.createdAt)}
                      />
                    );
                  })}
                </AnimatePresence>
              </ul>
            )}
            <a
              href="/jobs/"
              className="t-small mt-auto flex h-12 items-center gap-1.5 border-t border-line px-4 text-muted transition-colors duration-150 hover:text-ink focus-visible:-outline-offset-2 sm:px-5"
            >
              {data && data.total > newest.length ? `All ${data.total.toLocaleString("en-US")} jobs` : "All jobs"}
              <span aria-hidden>→</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
