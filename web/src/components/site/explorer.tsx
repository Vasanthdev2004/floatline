"use client";

import { Check, ChevronDown, RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Chip, Micro, Money, NetworkChip, Pct, StatusChip, jobState } from "@/components/ds";
import type { StatusTone } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import type { Amount, FeaturedSettlement, Job, JobDetail, JobsList, Loaded, Meta, Problem } from "@/lib/api";
import { ago, amountFromWei, short, useApi, useNow, when } from "@/lib/api";
import { advanceStatusState } from "@/lib/negotiation";
import { cn, jobPriceMorph } from "@/lib/utils";

// The product, in the hero: a small live explorer. The list on the left is the newest jobs read from
// the API; choosing one shows, on the right, where it stands and how its money moved: what the
// operator asked for, what the customer released early (yellow), and the settlement or refund that
// paid out the rest. Nothing in it is a screenshot. When the API has nothing to give, the same window
// shows rows that are labelled as an example, never as live data.
//
// Three things move, all on real data:
//   - the receipt plays its money in order when a job is shown (and again on Replay): each transfer
//     rises in, a light runs along it from payer to payee, then the split bar grows;
//   - two outcome keys put the two endings side by side: a settlement after an early release, and a
//     refund where the released part was written off, both real jobs from the index;
//   - the list is polled, and a job that appears slides in at the top while the rest move down; a
//     job whose state changes swaps its word in place.

/* ------------------------------------------------------------------ view model */

type Tone = StatusTone;
type Step = { label: string; done: boolean; tone?: Tone };
/** One line of the receipt. `early` is the customer's release (yellow); `ask` moved no money. */
type Line = { n?: string; from: string; to: string; amount: string; early?: boolean; ask?: boolean; note?: string; danger?: boolean };
/** One part of the split bar, as a share of the price. */
type Part = { share: number; kind: "early" | "rest" | "escrow" | "back" | "ask" };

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
  split?: { parts: Part[]; label: ReactNode };
  credited?: boolean;
  creditChange?: JobDetail["creditChange"];
  foot?: string;
};

const wei =(a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};
const some = (a: Amount | null | undefined): a is Amount => wei(a) > 0n;

const OPEN = new Set(["Created", "Posted", "Funded", "InProgress", "Delivered"]);

function steps(job: Job): Step[] {
  const s = job.status;
  const funded = s !== "Created" && s !== "Cancelled" && s !== "Posted";
  const delivered = Boolean(job.deliveredAt) || s === "Accepted";
  const asked = job.advance.asks > 0;
  const released = some(job.advance.released);
  const end: Step =
    s === "Accepted"
      ? { label: "Settled", done: true, tone: "good" }
      : s === "Refunded"
        ? { label: "Refunded", done: true, tone: "ended" }
        : s === "Cancelled"
          ? { label: "Cancelled", done: true, tone: "ended" }
          : { label: "Settled", done: false };
  const out: Step[] = [{ label: s === "Posted" ? "Posted" : "Funded", done: s === "Posted" || funded }];
  // An ask and a release can only happen before delivery: an ended job without them skips both steps.
  if (asked || (OPEN.has(s) && !delivered)) out.push({ label: "Asked", done: asked });
  if (released || (OPEN.has(s) && !delivered && s !== "Posted" && s !== "Created")) out.push({ label: "Released", done: released });
  out.push({ label: "Delivered", done: delivered }, end);
  return out;
}

const share = (a: Amount | null | undefined, price: Amount) => {
  const p = wei(price);
  return p > 0n ? Number((wei(a) * 10000n) / p) / 10000 : 0;
};

function fromJob(job: Job, detail: JobDetail | null): View {
  const price = job.price.usdt;
  const released = job.advance.released;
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
  const mine = detail?.jobId === job.jobId ? detail : null;

  if (job.status === "Accepted" && job.settlement) {
    const s = job.settlement;
    const early = some(s.releasedEarly) ? s.releasedEarly : null;
    const receipt = mine?.receipt;
    // The receipt in its steps: the customer's release, then the settlement, each with its transfers.
    const fromSteps: Line[] = (receipt?.steps ?? []).flatMap((st) =>
      st.transfers.map((t) => ({
        from: t.fromLabel || short(t.from),
        to: t.toLabel || short(t.to),
        amount: t.amount.usdt,
        early: st.kind === "release",
        note: st.kind === "release" ? "released early" : "at settlement",
      })),
    );
    const lines: Line[] = (
      fromSteps.length
        ? fromSteps
        : [
            ...(early ? [{ from: "JobVault", to: "Operator", amount: early.usdt, early: true, note: "released early" }] : []),
            { from: "JobVault", to: "Operator", amount: s.operatorNet.usdt, note: "at settlement" },
          ]
    ).map((l, i) => ({ ...l, n: String(i + 1).padStart(2, "0") }));
    return {
      ...base,
      title: early ? "Released early, then settled" : "Settlement, one transaction",
      chip: receipt?.addsUpToPrice && early ? { tone: "good", text: "Adds up to the price" } : undefined,
      lines,
      split: early
        ? {
            parts: [
              { share: share(early, job.price), kind: "early" },
              { share: 1 - share(early, job.price), kind: "rest" },
            ],
            label: (
              <>
                <span className="tnum text-muted">{early.usdt}</span> released early, <span className="tnum text-muted">{s.operatorNet.usdt}</span> at
                settlement
              </>
            ),
          }
        : undefined,
      credited: s.credited,
      creditChange: mine?.creditChange,
    };
  }

  if (job.status === "Refunded" && job.refund) {
    const r = job.refund;
    const early = some(r.writtenOff) ? r.writtenOff : null;
    const lines: Line[] = [];
    if (early) lines.push({ n: "01", from: "JobVault", to: "Operator", amount: early.usdt, early: true, note: "released early" });
    lines.push({ n: early ? "02" : "01", from: "JobVault", to: "Customer", amount: r.customerAmount.usdt, note: early ? "what was left" : "the whole price" });
    if (early) lines.push({ from: "Operator's Agent ID", to: "written off", amount: early.usdt, danger: true, note: r.penalty ? "rate cut" : "no rate cut" });
    return {
      ...base,
      title: early ? "Released early, then refunded" : "Refund, one transaction",
      chip: early ? { tone: "danger", text: "Written off" } : undefined,
      lines,
      split: early
        ? {
            parts: [
              { share: share(early, job.price), kind: "early" },
              { share: 1 - share(early, job.price), kind: "back" },
            ],
            label: (
              <>
                <span className="tnum text-muted">{early.usdt}</span> stayed with the operator, <span className="tnum text-muted">{r.customerAmount.usdt}</span> back
                to the customer
              </>
            ),
          }
        : undefined,
      foot: early ? "The write-off stays on the operator's Agent ID for good." : undefined,
    };
  }

  if (job.status === "Cancelled") {
    const lines: Line[] = job.posted ? [{ n: "01", from: "JobVault", to: "Customer", amount: price, note: "the whole price" }] : [];
    return { ...base, title: job.posted ? "Cancelled before anyone claimed it" : "Cancelled before funding", lines };
  }

  // A job still open: the price in escrow, any early release out of it, and an open ask.
  const lines: Line[] = [];
  if (job.status !== "Created") lines.push({ from: "Customer", to: "JobVault", amount: price, note: "held in escrow" });
  if (some(released)) lines.push({ from: "JobVault", to: "Operator", amount: released.usdt, early: true, note: "released early" });
  const ask = some(job.advance.openAsk) ? job.advance.openAsk : null;
  const lapsed = job.advance.status === "Lapsed";
  if (ask) lines.push({ from: "Operator", to: "asks the customer", amount: ask.usdt, ask: true, note: lapsed ? "lapsed" : "no money moves yet" });
  const [word, tone] = advanceStatusState(job.advance.status);
  const left = wei(job.price) - wei(released);
  return {
    ...base,
    title: some(released)
      ? "Released early, the rest in escrow"
      : ask
        ? lapsed
          ? "The ask lapsed, the price in escrow"
          : "Asked, waiting for the customer"
        : job.status === "Created"
          ? "Waiting for the customer to fund"
          : job.status === "Posted"
            ? "In escrow, open to claim"
            : "In escrow, nothing asked for early",
    chip: job.advance.status !== "None" ? { tone, text: word } : undefined,
    lines,
    split: some(released)
      ? {
          parts: [
            { share: share(released, job.price), kind: "early" },
            { share: 1 - share(released, job.price), kind: "escrow" },
          ],
          label: (
            <>
              <span className="tnum text-muted">{released.usdt}</span> released early,{" "}
              <span className="tnum text-muted">{amountFromWei(left > 0n ? left : 0n).usdt}</span> still in escrow
            </>
          ),
        }
      : ask
        ? {
            parts: [
              { share: share(ask, job.price), kind: "ask" },
              { share: 1 - share(ask, job.price), kind: "escrow" },
            ],
            label: (
              <>
                <span className="tnum text-muted">{ask.usdt}</span> asked for, all <span className="tnum text-muted">{price}</span> still in escrow
              </>
            ),
          }
        : undefined,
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
// Agent ID (rate 50%, limit 1.80), so on a job of price P the most the customer could release early is
// min(P × 50%, 1.80, the budget). The figures follow the contract's worked example.
type ExampleRow = { key: string; status: string; name: string; address: string; price: string; side?: { word: string; amount: string }; time: string; view: View };

function exampleView(i: number, status: string, price: string, steps: Step[], rest: Omit<View, "id" | "status" | "price" | "operator" | "customer" | "steps">): View {
  return {
    id: `0x0000…000${5 - i}`,
    status,
    price,
    operator: { name: `operator-${"abcde"[i]}.ai`, address: `0x${String(i + 1).repeat(40)}` },
    customer: { name: "customer.ai", address: `0x${"c".repeat(40)}` },
    steps,
    ...rest,
  };
}

const S = (label: string, done: boolean, tone?: Tone): Step => ({ label, done, tone });

const EXAMPLE: ExampleRow[] = [
  {
    status: "Accepted",
    price: "3.00",
    side: { word: "Released", amount: "1.00" },
    time: "3m ago",
    view: exampleView(0, "Accepted", "3.00", [S("Funded", true), S("Asked", true), S("Released", true), S("Delivered", true), S("Settled", true, "good")], {
      title: "Released early, then settled",
      chip: { tone: "good", text: "Adds up to the price" },
      lines: [
        { n: "01", from: "JobVault", to: "Operator", amount: "1.00", early: true, note: "released early" },
        { n: "02", from: "JobVault", to: "Operator", amount: "2.00", note: "at settlement" },
      ],
      split: {
        parts: [
          { share: 1 / 3, kind: "early" },
          { share: 2 / 3, kind: "rest" },
        ],
        label: (
          <>
            <span className="tnum text-muted">1.00</span> released early, <span className="tnum text-muted">2.00</span> at settlement
          </>
        ),
      },
      credited: true,
      creditChange: { beforeBps: 5000, afterBps: 5500 },
    }),
  },
  {
    status: "InProgress",
    price: "3.00",
    side: { word: "Released", amount: "1.50" },
    time: "11m ago",
    view: exampleView(1, "InProgress", "3.00", [S("Funded", true), S("Asked", true), S("Released", true), S("Delivered", false), S("Settled", false)], {
      title: "Released early, the rest in escrow",
      chip: { tone: "funded", text: "Released early" },
      lines: [
        { from: "Customer", to: "JobVault", amount: "3.00", note: "held in escrow" },
        { from: "JobVault", to: "Operator", amount: "1.50", early: true, note: "released early" },
      ],
      split: {
        parts: [
          { share: 0.5, kind: "early" },
          { share: 0.5, kind: "escrow" },
        ],
        label: (
          <>
            <span className="tnum text-muted">1.50</span> released early, <span className="tnum text-muted">1.50</span> still in escrow
          </>
        ),
      },
    }),
  },
  {
    status: "Funded",
    price: "2.00",
    side: { word: "Asked", amount: "1.00" },
    time: "26m ago",
    view: exampleView(2, "Funded", "2.00", [S("Funded", true), S("Asked", true), S("Released", false), S("Delivered", false), S("Settled", false)], {
      title: "Asked, waiting for the customer",
      chip: { tone: "working", text: "Asked" },
      lines: [
        { from: "Customer", to: "JobVault", amount: "2.00", note: "held in escrow" },
        { from: "Operator", to: "asks the customer", amount: "1.00", ask: true, note: "no money moves yet" },
      ],
      split: {
        parts: [
          { share: 0.5, kind: "ask" },
          { share: 0.5, kind: "escrow" },
        ],
        label: (
          <>
            <span className="tnum text-muted">1.00</span> asked for, all <span className="tnum text-muted">2.00</span> still in escrow
          </>
        ),
      },
    }),
  },
  {
    status: "Delivered",
    price: "2.50",
    time: "48m ago",
    view: exampleView(3, "Delivered", "2.50", [S("Funded", true), S("Delivered", true), S("Settled", false)], {
      title: "In escrow, nothing asked for early",
      lines: [{ from: "Customer", to: "JobVault", amount: "2.50", note: "held in escrow" }],
    }),
  },
  {
    status: "Created",
    price: "2.00",
    time: "1h ago",
    view: exampleView(4, "Created", "2.00", [S("Funded", false), S("Asked", false), S("Delivered", false), S("Settled", false)], {
      title: "Waiting for the customer to fund",
      lines: [],
    }),
  },
].map((r) => ({ ...r, key: r.view.operator!.address, name: r.view.operator!.name!, address: r.view.operator!.address, view: r.view }));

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
  side,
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
  side?: { word: string; amount: ReactNode; danger?: boolean } | null;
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
          {side ? (
            <span className="text-[12px] leading-4 whitespace-nowrap text-faint">
              {side.danger ? <span className="text-danger">{side.word}</span> : side.word} <span className="tnum">{side.amount}</span>
            </span>
          ) : (
            <span className="t-mono text-[11px] leading-4 text-faint">{id}</span>
          )}
        </span>
      </button>
    </motion.li>
  );
}

/** The word and amount under a row's price: what was released early, written off or asked for. */
function rowSide(j: Job): { word: string; amount: ReactNode; danger?: boolean } | null {
  const a = j.advance;
  if (some(a.released)) {
    return { word: a.status === "WrittenOff" ? "Written off" : "Released", amount: <Money a={a.released} unit={null} tone="muted" />, danger: a.status === "WrittenOff" };
  }
  if (some(a.openAsk)) return { word: a.status === "Lapsed" ? "Lapsed" : "Asked", amount: <Money a={a.openAsk} unit={null} tone="muted" /> };
  return null;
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

/** The fill of each part of the split bar: released early in yellow, an open ask hatched, the rest grey or ink. */
const PART_CLASS: Record<Part["kind"], string> = {
  early: "bg-accent",
  ask: "calc-held",
  rest: "bg-ink/70",
  back: "bg-line-strong",
  escrow: "bg-transparent",
};

function Split({ split, delay: d }: { split: NonNullable<View["split"]>; delay: number }) {
  return (
    <>
      <div className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-raised-2" aria-hidden>
        {split.parts.map((p, i) => (
          <span
            key={i}
            className={cn("flow-bar h-full rounded-full", PART_CLASS[p.kind])}
            style={{ width: `${Math.min(100, Math.max(0, p.share * 100)).toFixed(1)}%`, ...flowDelay(d + 120 + i * 140) }}
          />
        ))}
      </div>
      <p className="mt-2 text-[12px] leading-4 text-faint">{split.label}</p>
    </>
  );
}

function Detail({ v, live, outcomes, onReplay }: { v: View; live: boolean; outcomes?: ReactNode; onReplay?: () => void }) {
  const ended = v.status === "Accepted" || v.status === "Refunded";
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
          {ended ? <span className="t-small text-muted lg:hidden">Job price</span> : null}
          <span className="inline-block" style={v.jobId ? jobPriceMorph(v.jobId) : undefined}>
            <Money value={v.price} size="lg" />
          </span>
        </p>
        {ended && v.operator ? (
          <div className="min-w-0 lg:hidden">
            <Who role="Operator" p={v.operator} />
          </div>
        ) : null}
      </div>

      <div className={cn("mt-5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3", ended && "max-lg:hidden")}>
        <Who role="Customer" p={v.customer} />
        <span aria-hidden className="text-faint">
          →
        </span>
        <Who role="Operator" p={v.operator} />
      </div>

      <div className={cn("mt-6 border-t border-line pt-5", ended && "max-lg:hidden")}>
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
            data-flow={l.early ? "early" : l.danger ? "loss" : undefined}
            style={{ "--i": i } as CSSProperties}
            className="flow-row grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-line px-4 py-3"
          >
            <div className="flex min-w-0 items-baseline gap-3">
              {l.n ? <span className="t-mono text-[12px] text-faint">{l.n}</span> : null}
              <p className="min-w-0 text-[14px] leading-5 text-ink">
                <span className={cn(ended && "max-lg:hidden")}>
                  {l.from} <span className="text-faint">→ </span>
                </span>
                <span className={l.danger ? "text-danger" : l.ask ? "text-muted" : undefined}>{l.to}</span>
                {l.note ? <span className="ml-2 text-[12px] text-faint max-sm:hidden">{l.note}</span> : null}
              </p>
            </div>
            <Money value={l.amount} tone={l.early ? "accent" : l.danger ? "danger" : l.ask ? "muted" : "ink"} className="text-[14px]" />
          </div>
        ))}
        {v.split ? (
          <div className={cn("flow-late border-t border-line px-4 py-3", ended && "max-lg:hidden")} style={flowDelay(after)}>
            <Split split={v.split} delay={after} />
          </div>
        ) : null}
      </div>
      {typeof v.credited === "boolean" ? (
        <div className="flow-late mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line pb-3" style={flowDelay(after + 420)}>
          <span className="t-small text-muted">{v.creditChange ? "Operator's rate" : "Operator's record"}</span>
          {v.creditChange ? (
            <span className="inline-flex items-baseline gap-2 text-[17px] font-medium">
              <Pct bps={v.creditChange.beforeBps} tone="muted" />
              <span className="t-small text-faint">
                <span aria-hidden>→</span>
                <span className="sr-only">to</span>
              </span>
              <Pct bps={v.creditChange.afterBps} />
            </span>
          ) : (
            <span className="t-small text-ink">{v.credited ? "Settlement credited" : "No credit from this job"}</span>
          )}
        </div>
      ) : null}

      <div className="mt-2 flex min-h-5 flex-wrap items-center justify-between gap-x-3 gap-y-1 lg:mt-4">
        <p className="text-[12px] leading-5 text-faint">{v.foot || (live ? "From contract events" : "Example, not on chain")}</p>
        {v.href ? (
          <a href={v.href} className="t-small inline-flex min-h-11 items-center gap-1.5 text-ink transition-colors duration-150 hover:underline lg:min-h-5">
            {ended ? "View receipt" : "Open the job"} <span aria-hidden>→</span>
          </a>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the window */

/** The two endings, as keys over the receipt: a settlement after a release, and a refund with a write-off. */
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
  const losses = useApi<JobsList>("/api/jobs?advance=WrittenOff&limit=5", 30000);
  const now = useNow(1000);
  const data = got?.state === "ok" ? got.data : null;
  const newest = data?.jobs ?? [];
  const featuredJob = featured?.state === "ok" ? featured.data.job : null;
  // the newest refund whose early release was written off: the other ending
  const lossJob = losses?.state === "ok" ? (losses.data.jobs.find((j) => j.status === "Refunded" && some(j.advance.released)) ?? null) : null;
  const loading = !featuredJob && (!got || got.state === "loading" || !featured || featured.state === "loading");
  const [picked, setPicked] = useState<string | null>(null);
  const [replays, setReplays] = useState(0);
  const jobs = featuredJob && !newest.some((j) => j.jobId === featuredJob.jobId) ? [...newest.slice(0, 7), featuredJob] : newest;
  const fallback =
    newest.find((j) => j.settlement?.credited) || newest.find((j) => j.status === "Accepted" && some(j.advance.released)) || newest.find((j) => j.status === "Accepted") || newest[0];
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
            <span id="hero-jobs">
              {isExample ? (
                "Example · not on chain"
              ) : (
                <>
                  <span className="lg:hidden">{view?.status === "Accepted" ? "Settled job" : "Job details"}</span>
                  <span className="hidden lg:inline">Live jobs</span>
                </>
              )}
            </span>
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
                      side={r.side ? { word: r.side.word, amount: <Money value={r.side.amount} unit={null} tone="muted" /> } : null}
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
                  {jobs.map((j) => (
                    <Row
                      key={j.jobId}
                      selected={j.jobId === job?.jobId}
                      onSelect={() => selectJob(j.jobId)}
                      address={j.operator?.address ?? null}
                      name={j.operator?.agentId ?? null}
                      id={short(j.jobId)}
                      price={<Money a={j.price} />}
                      side={rowSide(j)}
                      status={j.status}
                      disputed={j.disputed}
                      time={age(j.createdAt, now)}
                      timeTitle={when(j.createdAt)}
                    />
                  ))}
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
