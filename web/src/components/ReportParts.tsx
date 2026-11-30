"use client";

import { Identicon } from "@/components/ds/identicon";
import { Money } from "@/components/ds";
import { amountFromWei, short, type Amount, type Job, type Party } from "@/lib/api";
import { cn } from "@/lib/utils";

// Small pieces shared by the open-work board, the reports index and a report page.

/** A party inline: its identicon and Agent ID name (or the short address). */
export function Who({ p, size = 20, className }: { p: Party | null | undefined; size?: number; className?: string }) {
  if (!p) return <span className={cn("text-faint", className)}>not claimed yet</span>;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2 align-middle", className)}>
      <Identicon address={p.address} size={size} className="shrink-0 rounded-[4px]" />
      <span className={cn("truncate", p.agentId ? "text-ink" : "t-mono text-muted")}>{p.agentId || short(p.address)}</span>
    </span>
  );
}

const wei = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/** The share of `whole` that `part` is, as a percentage for a bar width. */
const pctOf = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);

/** The two parts of a job's price, left to right: what the customer released early, then the rest. */
type Parts = {
  early: Amount | null;
  rest: { amount: Amount; label: string; fill: string };
  aria: string;
  writtenOff: boolean;
};

const HATCH = "bg-[repeating-linear-gradient(90deg,var(--color-line-strong)_0_6px,transparent_6px_10px)]";

/**
 * How a job's price splits. Released early (yellow) comes first: the part the customer chose to pay
 * before delivery. Then, on a settled job, what JobVault paid the operator at settlement (ink); on a
 * refund, what went back to the customer (grey); on a live job, what is still in escrow (hatched).
 * The two parts add up to the price.
 */
function parts(job: Job): Parts | null {
  const s = job.settlement;
  const r = job.refund;
  if (job.status === "Accepted" && s) {
    const early = wei(s.releasedEarly) > 0n ? s.releasedEarly : null;
    return {
      early,
      rest: { amount: s.operatorNet, label: "At settlement", fill: "bg-ink/70" },
      aria: early
        ? `${early.usdt} USDT released early, then ${s.operatorNet.usdt} USDT at settlement: ${job.price.usdt} USDT in all`
        : `${s.operatorNet.usdt} USDT paid at settlement, nothing released early`,
      writtenOff: false,
    };
  }
  if (job.status === "Refunded" && r) {
    const early = wei(r.writtenOff) > 0n ? r.writtenOff : null;
    return {
      early,
      rest: { amount: r.customerAmount, label: "Back to the customer", fill: "bg-line-strong" },
      aria: early
        ? `${early.usdt} USDT released early and written off, then ${r.customerAmount.usdt} USDT back to the customer: ${job.price.usdt} USDT in all`
        : `${r.customerAmount.usdt} USDT back to the customer, nothing released early`,
      writtenOff: !!early,
    };
  }
  if (job.status === "Cancelled" || job.status === "Created") return null;
  const released = job.advance?.released;
  const early = released && wei(released) > 0n ? released : null;
  const leftWei = wei(job.price) - wei(early);
  const left = amountFromWei(leftWei > 0n ? leftWei : 0n);
  return {
    early,
    rest: { amount: left, label: "Still in escrow", fill: HATCH },
    aria: early ? `${early.usdt} USDT released early, ${left.usdt} USDT still in escrow` : `${job.price.usdt} USDT held in escrow`,
    writtenOff: false,
  };
}

/**
 * Where a job's price went, as one bar whose two parts add up to the price: released early in
 * yellow, then the settlement, the refund or what is still in escrow. The proportions are the
 * contract's own amounts.
 */
export function MoneyBar({ job, className, legend = true }: { job: Job; className?: string; legend?: boolean }) {
  const p = parts(job);
  if (!p) {
    const what = job.status === "Cancelled" ? "Cancelled" : "Waiting for the customer to fund";
    return (
      <div className={className}>
        <div className="h-2 w-full overflow-hidden rounded-full bg-raised" role="img" aria-label={what} />
        {legend ? <p className="t-small mt-2 text-muted">{what}</p> : null}
      </div>
    );
  }
  const whole = wei(p.early) + wei(p.rest.amount);
  const first = p.early ? pctOf(wei(p.early), whole) : 0;
  return (
    <div className={className}>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-raised" role="img" aria-label={p.aria}>
        {p.early ? <span className="h-full bg-accent" style={{ width: `${first}%` }} /> : null}
        <span className={cn("h-full flex-1", p.rest.fill, p.early && "ml-0.5")} />
      </div>
      {legend ? (
        <p className="t-small mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted">
          {p.early ? (
            <span>
              {p.writtenOff ? (
                <>
                  Released early, <span className="text-danger">written off</span>
                </>
              ) : (
                "Released early"
              )}{" "}
              <Money a={p.early} tone="accent" />
            </span>
          ) : (
            <span>Nothing released early</span>
          )}
          <span>
            {p.rest.label} <Money a={p.rest.amount} />
          </span>
        </p>
      ) : null}
    </div>
  );
}

/** How much of the time to claim is left, as a thin bar that empties toward the deadline. */
export function TimeLeft({ from, to, now, className }: { from: string; to: string; now: number; className?: string }) {
  const a = Date.parse(from);
  const b = Date.parse(to);
  const left = now > 0 && b > a ? Math.max(0, Math.min(1, (b - now) / (b - a))) : 1;
  return (
    <div className={cn("h-1 w-full overflow-hidden rounded-full bg-raised", className)} aria-hidden>
      <span className="block h-full rounded-full bg-ink/60 transition-[width] duration-700" style={{ width: `${(left * 100).toFixed(1)}%` }} />
    </div>
  );
}

/** "1d 4h", "5h", "40m": a time still to run. */
export function left(to: string, now: number): string {
  if (!now) return "";
  const s = Math.floor((Date.parse(to) - now) / 1000);
  if (!Number.isFinite(s) || s <= 0) return "past the deadline";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  if (d) return `${d}d ${h}h left`;
  if (h) return `${h}h left`;
  return `${Math.max(1, Math.floor(s / 60))}m left`;
}
